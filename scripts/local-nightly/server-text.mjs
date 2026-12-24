/**
 * What each language server said, recorded beside a harness run (#6498). Loaded
 * with `node --import` before `scripts/smoke-tools.mjs`, it notes every child's
 * stderr and, from its LSP stdout, the log messages and the diagnostics.
 *
 * It overrides `emit` on the two streams and adds no listener: a `data`
 * listener would start the stream before the client reads it, and change the
 * timing this run is meant to show.
 */
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const out = process.env.PI_LENS_SERVER_TEXT;
const MAX_TEXT = 2_000;
const MAX_BYTES = 32 * 1024 * 1024;
const HEADER_END = Buffer.from("\r\n\r\n");

/** The text of one LSP message, or undefined when it says nothing to a reader. */
export function textOfMessage(message) {
	const { method, params, result } = message ?? {};
	if (method === "window/logMessage" || method === "window/showMessage")
		return { kind: method, text: String(params?.message ?? "") };
	const diagnostics =
		method === "textDocument/publishDiagnostics"
			? params?.diagnostics
			: result?.items;
	const isReport =
		method === "textDocument/publishDiagnostics" ||
		result?.kind === "full" ||
		result?.kind === "unchanged";
	if (!isReport) return undefined;
	const file = params?.uri ? path.posix.basename(params.uri) : "pull";
	const version = params?.version === undefined ? "" : ` v${params.version}`;
	const lines = Array.isArray(diagnostics)
		? diagnostics.map(
				(d) => `line ${(d.range?.start?.line ?? -1) + 1}: ${d.message}`,
			)
		: [String(result?.kind)];
	return {
		kind: "diagnostics",
		text: `${file}${version}: ${lines.length === 0 ? "none" : lines.join(" | ")}`,
	};
}

/** Feed stderr chunks in, get each whole line out; `end` gives the last one. */
export function lineReader(onLine) {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	return {
		push(chunk) {
			const lines = (pending + decoder.write(Buffer.from(chunk))).split("\n");
			pending = lines.pop();
			for (const line of lines) onLine(line);
			if (pending.length <= MAX_TEXT) return;
			onLine(pending);
			pending = "";
		},
		end() {
			if (pending !== "") onLine(pending);
			pending = "";
		},
	};
}

/** Feed stdout chunks in, get each whole LSP message out. */
export function frameReader(onMessage) {
	let pending = Buffer.alloc(0);
	let dead = false;
	return (chunk) => {
		if (dead) return;
		pending = Buffer.concat([pending, Buffer.from(chunk)]);
		for (;;) {
			const end = pending.indexOf(HEADER_END);
			if (end < 0) {
				// Not an LSP stream: stop keeping its output.
				if (pending.length > 4_096) dead = true;
				if (dead) pending = Buffer.alloc(0);
				return;
			}
			const length = /^Content-Length: (\d+)$/im.exec(
				pending.subarray(0, end).toString("latin1"),
			);
			if (!length) {
				dead = true;
				pending = Buffer.alloc(0);
				return;
			}
			const start = end + HEADER_END.length;
			const stop = start + Number(length[1]);
			if (pending.length < stop) return;
			const body = pending.subarray(start, stop).toString("utf8");
			pending = pending.subarray(stop);
			try {
				onMessage(JSON.parse(body));
			} catch {
				// The client under test reports a malformed message; this only listens.
			}
		}
	};
}

if (out) {
	const { runningItem } = await import(
		pathToFileURL(path.resolve("scripts/lib/settle-guard.mjs")).href
	);
	let written = 0;
	const record = (lang, command, pid, { kind, text }) => {
		const said = text.trim();
		if (said === "" || written > MAX_BYTES) return;
		const line = `${JSON.stringify({
			at: Date.now(),
			lang,
			command,
			pid,
			kind,
			text: said.slice(0, MAX_TEXT),
		})}\n`;
		written += line.length;
		try {
			fs.appendFileSync(out, line);
		} catch (error) {
			// This runs inside the child's stream: stop recording, keep the data.
			written = Number.POSITIVE_INFINITY;
			console.error(`server text is no longer recorded: ${error.message}`);
		}
	};
	const watch = (stream, onChunk, onEnd) => {
		if (!stream) return;
		const emit = stream.emit;
		stream.emit = function (event, ...args) {
			if (event === "data") onChunk(args[0]);
			if (event === "close") onEnd?.();
			return emit.call(this, event, ...args);
		};
	};
	const start = ChildProcess.prototype.spawn;
	ChildProcess.prototype.spawn = function (options) {
		const result = start.call(this, options);
		const command = path.basename(this.spawnfile ?? options.file);
		// A server can outlive its fixture; its text belongs to the one it served.
		const lang = runningItem?.() ?? "unknown";
		const errors = lineReader((text) =>
			record(lang, command, this.pid, { kind: "stderr", text }),
		);
		watch(this.stderr, errors.push, errors.end);
		watch(
			this.stdout,
			frameReader((message) => {
				const said = textOfMessage(message);
				if (said) record(lang, command, this.pid, said);
			}),
		);
		return result;
	};
}
