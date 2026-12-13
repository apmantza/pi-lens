// #6081: hold the real heartbeat's filesystem read across pi's real quit.
import fs from "node:fs";
import path from "node:path";
import { updateHeartbeat } from "../../../../clients/instance-registry.js";

export default function stallRegistry(pi) {
	pi.registerCommand("real-harness-stall-registry", {
		description: "Hold a heartbeat across shutdown",
		handler: async () => {
			const original = fs.promises.readFile;
			let entered;
			const ready = new Promise((resolve) => {
				entered = resolve;
			});
			fs.promises.readFile = async function (...args) {
				if (args[0] === path.join(process.env.PI_LENS_HOME, "instances.json")) {
					fs.promises.readFile = original;
					entered();
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
				return original.apply(this, args);
			};
			void updateHeartbeat();
			await ready;
		},
	});
}
