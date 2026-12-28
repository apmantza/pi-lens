// The one child entry for `child` rows of the read-only linter check (#5310):
// each package part runs that tool's own API with fixing forced off, inside a
// process the runner's spawn budget can kill and a rule's late throw cannot
// reach the host.
//
// argv: <tool> <package entry module> <cwd> <tool argv...>
// Output and exit codes follow the tool's own CLI where one exists.
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [tool, entry, cwd, ...args] = process.argv.slice(2);

function fail(thrown, exitCode = 2) {
	process.stderr.write(
		`${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}\n`,
		() => process.exit(exitCode),
	);
}

process.on("uncaughtException", (thrown) => fail(thrown));

async function runMarkdownlint(mod) {
	if (typeof mod.main !== "function") {
		throw new Error(`${entry} exports no main`);
	}
	process.exitCode = await mod.main({
		directory: cwd,
		argv: args,
		optionsOverride: { fix: false },
		logMessage: (message) => process.stdout.write(`${message}\n`),
		logError: (message) => process.stderr.write(`${message}\n`),
	});
}

function stylelintTargets(argv) {
	const files = [];
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (
			arg === "--formatter" ||
			arg === "-f" ||
			arg === "--config" ||
			arg === "-c"
		) {
			index += 1;
			continue;
		}
		if (arg === "--") {
			files.push(...argv.slice(index + 1));
			break;
		}
		if (arg.startsWith("-")) continue;
		files.push(arg);
	}
	return files;
}

async function runStylelint(mod) {
	const stylelint = mod.default;
	if (
		!stylelint ||
		typeof stylelint.resolveConfig !== "function" ||
		typeof stylelint.lint !== "function"
	) {
		throw new Error(`${entry} exports no stylelint API`);
	}
	const files = stylelintTargets(args);
	if (files.length === 0) {
		throw new Error("stylelint read-only check needs a target file");
	}
	const reports = [];
	let errored = false;
	for (const file of files) {
		const target = path.resolve(cwd, file);
		const config = await stylelint.resolveConfig(target, { cwd });
		const result = await stylelint.lint({
			files: [target],
			config: { ...config, fix: false },
			formatter: "json",
			cwd,
		});
		if (result.errored) errored = true;
		reports.push(result.report);
	}
	if (reports.length === 1) {
		process.stdout.write(reports[0]);
	} else {
		const parsed = reports.map((report) => JSON.parse(report));
		process.stdout.write(JSON.stringify(parsed.flat()));
	}
	process.exitCode = errored ? 2 : 0;
}

try {
	const mod = await import(pathToFileURL(entry).href);
	if (tool === "markdownlint") await runMarkdownlint(mod);
	else if (tool === "stylelint") await runStylelint(mod);
	else throw new Error(`no read-only check child part for ${tool}`);
} catch (thrown) {
	fail(thrown, tool === "stylelint" ? 78 : 2);
}
