// Force the host to request a normal quit while its real heartbeat owns the
// registry lock. The read and rename remain real I/O; no timer releases them.
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import {
	settleRegistryWritesBeforeExit,
	updateHeartbeat,
} from "../../../clients/instance-registry.js";


export default function registryQuit6081(pi) {
	pi.registerCommand("registry-peer-quit-6081", {
		description: "Quit behind a live peer lock",
		handler: async (_args, ctx) => {
			await settleRegistryWritesBeforeExit();
			fs.writeFileSync(
				path.join(process.env.PI_LENS_HOME, "instances.json.lock"),
				`${process.ppid} ${Date.now()}\n`,
			);
			ctx.shutdown();
		},
	});
	pi.registerCommand("registry-quit-6081", {
		description: "Quit while a registry heartbeat holds its lock",
		handler: async (args, ctx) => {
			const [delay, peer] = args.split(" ");
			const stall = Number(delay) || 0;
			if (peer === "exit" || peer === "exit-ts") {
				process.prependOnceListener("exit", () => {
					fs.writeFileSync(path.join(process.env.PI_LENS_HOME, "instances.json.lock"), `${process.ppid} ${Date.now()}\n`);
				});
			} else if (peer === "early" || peer === "late" || peer === "release") {
				const unlink = fs.unlinkSync;
				const lock = path.join(process.env.PI_LENS_HOME, "instances.json.lock");
				if (peer === "release") process.prependOnceListener("exit", () => fs.rmSync(lock, { force: true }));
				fs.unlinkSync = function (file) {
					const result = unlink.call(this, file);
					if (file === lock) {
						fs.unlinkSync = unlink;
						syncBuiltinESMExports();
						fs.writeFileSync(lock, `${process.ppid} ${Date.now()}\n`);
						if (peer === "early") setTimeout(() => unlink(lock), 100);
					}
					return result;
				};
				syncBuiltinESMExports();
			}
			let quitAt;
			const target = path.join(process.env.PI_LENS_HOME, "instances.json");
			const trace = (event) =>
				fs.appendFileSync(
					path.join(process.env.PI_LENS_HOME, "registry-order.log"),
					`${event}\n`,
				);

			const read = fs.promises.readFile;
			const rename = fs.promises.rename;
			let entered;
			const admission = new Promise((resolve) => {
				entered = resolve;
			});
			fs.promises.readFile = async function (file, ...args) {
				if (file === target) {
					fs.promises.readFile = read;
					trace("heartbeat lock held; read start");
					entered();
					if (peer === "never") return new Promise(() => {});
					if (stall) await new Promise((resolve) => setTimeout(resolve, stall));
				}
				return read.call(this, file, ...args);
			};
			fs.promises.rename = async function (from, to) {
				if (peer === "throw" && to === target) {
					fs.promises.rename = rename;
					throw Object.assign(new Error("injected EACCES"), { code: "EACCES" });
				}
				const result = await rename.call(this, from, to);
				if (to === target) trace("rename committed");
				return result;
			};
			process.once("exit", (code) =>
				trace(
					`quit-ms=${Date.now() - quitAt}; exit ${code}; row=${fs.readFileSync(target, "utf8").includes(`"pid":${process.pid}`)}`,
				),
			);
			trace("heartbeat queued");
			void updateHeartbeat();
			await admission;
			trace("quit requested while read in flight");
			quitAt = Date.now();
			ctx.shutdown();
		},
	});
}
