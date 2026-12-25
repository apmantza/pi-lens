// Stand-in for pi's cli at the process boundary of scripts/install-cell.mjs
// (#6481): `install <spec>` copies the package the test built, and
// `--mode rpc` answers get_commands. FAKE_CELL_FAULT injects one fault.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const fault = process.env.FAKE_CELL_FAULT;
const emit = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (process.argv[2] === "install") {
	fs.cpSync(
		process.env.FAKE_CELL_PACKAGE,
		path.join(process.env.PI_CODING_AGENT_DIR, "npm", "node_modules", "pi-lens"),
		{ recursive: true },
	);
	process.exit(fault === "install" ? 1 : 0);
}

// The cost a user pays once, on the first start after an install.
const marker = path.join(process.env.PI_LENS_HOME, "started");
const firstRun = !fs.existsSync(marker);
fs.writeFileSync(marker, "");
const cache = path.join(process.env.TMPDIR, "jiti");
fs.mkdirSync(cache, { recursive: true });
fs.writeFileSync(
	path.join(cache, "dist-index.abc.mjs"),
	"x".repeat(fault === "core" ? 6e6 : 2000),
);
// Reported by the peak-rss preload, without allocating it.
if (fault === "memory") process.resourceUsage = () => ({ maxRSS: 900 * 1024 });
if (fault === "extension-error")
	emit({
		type: "extension_error",
		extensionPath: "/x/pi-lens/dist/index.js",
		event: "session_start",
		error: "boom at start",
	});
const delay =
	fault === "slow-first" &&
	firstRun &&
	fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR, "npm"))
		? Number(process.env.FAKE_CELL_DELAY_MS)
		: 0;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.type !== "get_commands") return;
	setTimeout(
		() =>
			emit({
				id: message.id,
				type: "response",
				command: "get_commands",
				success: true,
				data: {
					commands: fault === "no-commands" ? [] : [{ name: "lens-toggle" }],
				},
			}),
		delay,
	);
});
