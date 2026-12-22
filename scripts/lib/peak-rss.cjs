// Preloaded into the pi process that `rpc-load-check.mjs` times (#6481): writes
// that process's peak resident set, in KiB, to PI_LENS_PEAK_RSS_FILE. A file
// and a timer, because the process is killed and runs no exit handler.
const fs = require("node:fs");
const file = process.env.PI_LENS_PEAK_RSS_FILE;
if (file) {
	const write = () => {
		try {
			fs.writeFileSync(file, String(process.resourceUsage().maxRSS));
		} catch {
			// an unwritten sample reads as "no memory figure", which the judge reds
		}
	};
	write();
	setInterval(write, 50).unref();
}
