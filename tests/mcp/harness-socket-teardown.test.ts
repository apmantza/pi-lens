/**
 * #4353: a Unix socket whose path passes `sun_path` is bound under a name cut
 * to the limit (the `.sock` tail goes first). Two consumers must remove that
 * name, not the one they computed:
 *
 *  - `McpHarness.dispose()` (recurrence prevented: `tool-registry-governance`
 *    and `tool-roster-budget` stranded `pi-lens-mcp-<hash>` sockets in every
 *    orchestrator lane, whose TMPDIR is long enough to hit the cut; a short CI
 *    TMPDIR never does, so the gate there stayed green);
 *  - the MCP server's own stale-socket unlink (recurrence prevented: a killed
 *    server left its socket, the next start failed `EADDRINUSE`, and the warm
 *    side-channel stayed down until the file was removed by hand).
 *
 * A longer cut also removes the workspace hash, so every workspace derives one
 * name. Recurrence prevented (#5488 review, F1): a server unlinked another
 * workspace's live socket at that name and answered its hook requests.
 *
 * Every server on ONE project derives the same name too. Recurrence prevented
 * (#5986): a second server unlinked the first server's live socket and bound
 * its own, so it answered the first session's PostToolUse and Stop hooks, and
 * once it exited the first session got `turn-end skipped (no-listener)` for
 * the rest of its life.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	boundUnixSocketKeepsIdentity,
	boundUnixSocketPath,
	ipcClaimLockPath,
	ipcPathForCwd,
	requestWarmAnalyze,
	requestWarmTurnEnd,
	withIpcClaimLock,
} from "../../clients/mcp/ipc.js";
import {
	connectOutcome,
	minTmpRootLength,
	setupTestEnvironment,
	tmpRootOfLength,
} from "../clients/test-utils.js";
import { McpHarness } from "./harness.js";

/** Sockets directly under `dir` (the file kind, not the name: the truncated
 *  name has no `.sock` suffix). */
function socketsIn(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter((name) => fs.lstatSync(path.join(dir, name)).isSocket());
}

/** The root length whose cut drops exactly the `.sock` tail of
 *  `pi-lens-mcp-<16 hex>.sock`: the bound name still holds the whole hash. */
const SOCK_ONLY_ROOT =
	(process.platform === "darwin" ? 104 : 108) - "/pi-lens-mcp-".length - 16;
const canPlaceSockOnlyCut = minTmpRootLength() <= SOCK_ONLY_ROOT;

/** A root of SOCK_ONLY_ROOT bytes and a workspace beside it. */
function sockOnlyRoot(): { longTmp: string; workspace: string } {
	const { tmpDir } = setupTestEnvironment("pi-lens-hs-");
	const workspace = path.join(tmpDir, "ws");
	fs.mkdirSync(workspace, { recursive: true });
	return { longTmp: tmpRootOfLength(SOCK_ONLY_ROOT), workspace };
}

/** A root of exactly 100 bytes: the cut then lands inside the workspace hash,
 *  so every workspace derives the same bound name, and the root's own random
 *  part keeps that name apart from other cases. */
const SHARED_NAME_ROOT = 100;
function sharedNameRoot(): { tmpDir: string; longTmp: string } {
	const { tmpDir } = setupTestEnvironment("pi-lens-hs-");
	return { tmpDir, longTmp: tmpRootOfLength(SHARED_NAME_ROOT) };
}

async function initialize(harness: McpHarness): Promise<void> {
	await harness.request(1, "initialize", {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "socket-teardown", version: "0" },
	});
}

describe.skipIf(process.platform === "win32")(
	"MCP socket teardown under a long TMPDIR (#4353)",
	() => {
		// lane: Unit tests (a short CI TMPDIR always has room); a dev box whose
		// TMPDIR is too long for a root of SOCK_ONLY_ROOT bytes skips these.
		it.skipIf(!canPlaceSockOnlyCut)(
			"McpHarness.dispose() removes the server's socket when the bound path was truncated",
			async () => {
				const { longTmp } = sockOnlyRoot();
				vi.stubEnv("TMPDIR", longTmp);
				try {
					const harness = new McpHarness({ developerTools: true });
					try {
						await initialize(harness);
						await harness.waitForStderr("warm side-channel listening at");
						// Not vacuous: the server really bound a socket under the long
						// root, and it is the truncated name, not the `.sock` one.
						const bound = socketsIn(longTmp);
						expect(
							bound.length,
							`no socket bound under ${longTmp} (${longTmp.length} chars)`,
						).toBeGreaterThan(0);
						expect(bound.every((name) => !name.endsWith(".sock"))).toBe(true);
					} finally {
						harness.dispose();
					}
					expect(socketsIn(longTmp)).toEqual([]);
				} finally {
					vi.unstubAllEnvs();
				}
			},
			60_000,
		);

		it.skipIf(!canPlaceSockOnlyCut)(
			"a server started after a killed one clears the stale truncated socket and listens",
			async () => {
				const { longTmp, workspace } = sockOnlyRoot();
				vi.stubEnv("TMPDIR", longTmp);
				const harnesses: McpHarness[] = [];
				try {
					const endpoint = ipcPathForCwd(workspace);
					const bound = boundUnixSocketPath(endpoint);
					expect(bound, "the cut keeps the hash and drops .sock").toBe(
						endpoint.slice(0, -".sock".length),
					);
					// A non-graceful end: SIGKILL runs no exit handler, so the socket
					// stays (on a short TMPDIR too; the next start unlinks it).
					const first = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(first);
					await initialize(first);
					await first.waitForStderr("warm side-channel listening at");
					await first.kill();
					expect(socketsIn(longTmp)).toHaveLength(1);
					expect(await connectOutcome(bound)).toBe("ECONNREFUSED");

					// The restart must unlink the BOUND name. Before #4353 it unlinked
					// the untruncated name, missed the file, and `listen` failed
					// EADDRINUSE, so the stale file kept refusing every connect.
					const second = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(second);
					await initialize(second);
					// The log names the file the server bound, not the one it derived.
					await second.waitForStderr(
						`warm side-channel listening at ${bound}\n`,
					);
					expect(await connectOutcome(bound)).toBe("connected");

					// A graceful end (stdin closed) leaves nothing behind.
					await second.closeInput();
					expect(socketsIn(longTmp)).toEqual([]);
				} finally {
					for (const harness of harnesses) harness.dispose();
					vi.unstubAllEnvs();
				}
			},
			60_000,
		);

		it.skipIf(!canPlaceSockOnlyCut)(
			"a server start leaves an unrelated regular file at the bound name alone",
			async () => {
				// Recurrence prevented (#4376 review r1, F2): the stale unlink named
				// the truncated path, so `$TMPDIR/pi-lens` (any file the cut lands
				// on) was deleted by the server.
				const { longTmp, workspace } = sockOnlyRoot();
				vi.stubEnv("TMPDIR", longTmp);
				const harnesses: McpHarness[] = [];
				try {
					const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
					expect(bound, "the cut lands in the file name").not.toBe(
						ipcPathForCwd(workspace),
					);
					fs.writeFileSync(bound, "user data");
					const harness = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(harness);
					await initialize(harness);
					await harness.waitForStderr("IPC listener unavailable");
					expect(fs.readFileSync(bound, "utf8")).toBe("user data");
					expect(await connectOutcome(bound)).not.toBe("connected");
				} finally {
					for (const harness of harnesses) harness.dispose();
					vi.unstubAllEnvs();
				}
			},
			60_000,
		);

		// lane: Unit tests (CI's short TMPDIR); a TMPDIR too long for a 100-byte
		// root skips this case.
		it.skipIf(minTmpRootLength() > SHARED_NAME_ROOT)(
			"servers for two workspaces that share a bound name neither bind it nor serve each other",
			async () => {
				const { tmpDir, longTmp } = sharedNameRoot();
				const wsA = path.join(tmpDir, "wsA");
				const wsB = path.join(tmpDir, "wsB");
				fs.mkdirSync(wsA, { recursive: true });
				fs.mkdirSync(wsB, { recursive: true });
				const file = path.join(wsA, "x.ts");
				fs.writeFileSync(file, "export const x = 1;\n");
				vi.stubEnv("TMPDIR", longTmp);
				const shared = boundUnixSocketPath(ipcPathForCwd(wsA));
				expect(shared, "the cut removed the workspace hash").toBe(
					boundUnixSocketPath(ipcPathForCwd(wsB)),
				);
				// A live listener already at the shared name: whatever owns it, a
				// server for either workspace must leave it in place.
				let reached = 0;
				const owner = net.createServer((socket) => {
					reached += 1;
					socket.destroy();
				});
				await new Promise<void>((resolve) => owner.listen(shared, resolve));
				const ownerInode = fs.lstatSync(shared).ino;
				const harnesses: McpHarness[] = [];
				try {
					for (const cwd of [wsA, wsB]) {
						const harness = new McpHarness({ developerTools: true, cwd });
						harnesses.push(harness);
						await initialize(harness);
						await harness.waitForStderr("[pi-lens-mcp] warm side-channel ");
					}
					const [serverA, serverB] = harnesses;
					expect(fs.lstatSync(shared).ino, "the live socket was replaced").toBe(
						ownerInode,
					);
					expect(await connectOutcome(shared)).toBe("connected");
					expect(reached).toBe(1);

					// A's hook does not dial the shared name: no listener there can be
					// told apart from another workspace's.
					expect(await requestWarmAnalyze(wsA, file, 2000)).toBeUndefined();
					expect(reached, "the hook dialed the shared name").toBe(1);
					for (const harness of [serverA, serverB]) {
						expect(harness?.stderrText()).not.toContain(
							`warm analyze: ${file}`,
						);
						expect(harness?.stderrText()).toContain(
							`warm side-channel unavailable: socket path exceeds the platform limit; bound name ${shared} no longer identifies this workspace\n`,
						);
					}
				} finally {
					for (const harness of harnesses) harness.dispose();
					(
						owner as net.Server & { closeAllConnections?: () => void }
					).closeAllConnections?.();
					await new Promise<void>((resolve) => owner.close(() => resolve()));
					vi.unstubAllEnvs();
				}
			},
			60_000,
		);
	},
);

/** The server's stderr lines that name a warm request it served. */
function servedLines(harness: McpHarness): string[] {
	return harness
		.stderrText()
		.split("\n")
		.filter((line) => /warm (analyze|turn-end):/.test(line));
}

interface HealthDegradation {
	kind: string;
	count: number;
	latestReasons: Array<{ subject: string; reason: string }>;
}

/** `pilens_health`'s rendered text and its structured degradation groups. */
async function health(
	harness: McpHarness,
	id: number,
): Promise<{ text: string; degradations: HealthDegradation[] }> {
	const response = await harness.request(id, "tools/call", {
		name: "pilens_health",
		arguments: {},
	});
	const text = (response.result as { content: { text: string }[] }).content[0]
		.text;
	const json = JSON.parse(
		text.match(/```json\n([\s\S]*)\n```/)?.[1] ?? "{}",
	) as { degradations?: HealthDegradation[] };
	return { text, degradations: json.degradations ?? [] };
}

// lane: Unit tests (POSIX). The name keeps the workspace hash under CI's
// TMPDIR and under an orchestrator lane's (the `.sock` tail cut only); a
// TMPDIR long enough to cut into the hash gets no warm channel at all, so the
// block skips there. The hash does not change the name's length. The claim
// lock cases bind one `pi-lens-XXXX` level deeper, so they also skip where
// that root cuts the hash (`canPlaceSockOnlyCut`), as under the pre-push
// hook's TMPDIR.
describe.skipIf(
	process.platform === "win32" ||
		!boundUnixSocketKeepsIdentity(ipcPathForCwd(process.cwd())),
)(
	"MCP workspace socket ownership across servers on one project (#5986)",
	() => {
		it("a second server leaves the first server's live socket, so the first keeps its hooks before and after the second exits", async () => {
			const { tmpDir } = setupTestEnvironment("pi-lens-own-");
			const workspace = path.join(tmpDir, "ws");
			fs.mkdirSync(workspace, { recursive: true });
			const files = ["a.ts", "b.ts"].map((name) => {
				const file = path.join(workspace, name);
				fs.writeFileSync(file, "export const x = 1;\n");
				return file;
			});
			const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
			const harnesses: McpHarness[] = [];
			try {
				const first = new McpHarness({ developerTools: true, cwd: workspace });
				harnesses.push(first);
				await initialize(first);
				await first.waitForStderr(`warm side-channel listening at ${bound}\n`);
				const ownerInode = fs.lstatSync(bound).ino;

				const second = new McpHarness({ developerTools: true, cwd: workspace });
				harnesses.push(second);
				await initialize(second);
				// Either outcome line: bound, or left to the owner.
				await second.waitForStderr("[pi-lens-mcp] warm side-channel ");

				// The hooks' own client calls (`mcp/analyze-cli.ts`) reach the owner.
				expect(await requestWarmAnalyze(workspace, files[0])).toBeDefined();
				const turnEnd = await requestWarmTurnEnd(workspace);
				expect(turnEnd.available).toBe(true);
				expect(servedLines(second)).toEqual([]);
				expect(servedLines(first)).toEqual([
					`[pi-lens-mcp] warm analyze: ${files[0]}`,
					`[pi-lens-mcp] warm turn-end: ${workspace}`,
				]);
				expect(fs.lstatSync(bound).ino, "the live socket was replaced").toBe(
					ownerInode,
				);
				// The refusal is one line and one degradation record, readable from
				// the server that made it.
				expect(second.stderrText()).toContain(
					`warm side-channel not bound: ${bound} is held (listener probe: live)`,
				);
				const secondHealth = await health(second, 2);
				expect(
					secondHealth.degradations.filter(
						(group) => group.kind === "mcp-warm-socket-held",
					),
				).toMatchObject([
					{
						count: 1,
						latestReasons: [{ subject: bound, reason: "listener probe: live" }],
					},
				]);
				expect(secondHealth.text).toContain("⚠ mcp-warm-socket-held: 1");

				// A graceful end of the refused server runs its exit cleanup, which
				// must not remove the owner's file.
				await second.closeInput();
				expect(fs.lstatSync(bound).ino).toBe(ownerInode);
				expect(await requestWarmAnalyze(workspace, files[1])).toBeDefined();
				expect((await requestWarmTurnEnd(workspace)).available).toBe(true);
				expect(servedLines(first).slice(2)).toEqual([
					`[pi-lens-mcp] warm analyze: ${files[1]}`,
					`[pi-lens-mcp] warm turn-end: ${workspace}`,
				]);
			} finally {
				for (const harness of harnesses.reverse()) harness.dispose();
			}
		}, 90_000);

		it("a killed server's socket is reclaimed by the next start", async () => {
			const { tmpDir } = setupTestEnvironment("pi-lens-own-");
			const workspace = path.join(tmpDir, "ws");
			fs.mkdirSync(workspace, { recursive: true });
			const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
			const harnesses: McpHarness[] = [];
			try {
				const killed = new McpHarness({ developerTools: true, cwd: workspace });
				harnesses.push(killed);
				await initialize(killed);
				await killed.waitForStderr(`warm side-channel listening at ${bound}\n`);
				// SIGKILL runs no exit handler: the file stays and nothing answers.
				await killed.kill();
				expect(await connectOutcome(bound)).toBe("ECONNREFUSED");

				const restarted = new McpHarness({
					developerTools: true,
					cwd: workspace,
				});
				harnesses.push(restarted);
				await initialize(restarted);
				await restarted.waitForStderr(
					`warm side-channel listening at ${bound}\n`,
				);
				expect(await connectOutcome(bound)).toBe("connected");
			} finally {
				for (const harness of harnesses.reverse()) harness.dispose();
			}
		}, 90_000);

		// A dial that fails with anything but a no-listener errno cannot prove
		// the socket stale, so the start keeps it. A socket with no permission
		// bits refuses the dial with EACCES; root ignores the bits, so the dial
		// would land and the case cannot run there.
		it.skipIf(process.getuid?.() === 0)(
			"a socket the dial cannot judge is kept",
			async () => {
				const { tmpDir } = setupTestEnvironment("pi-lens-own-");
				const workspace = path.join(tmpDir, "ws");
				fs.mkdirSync(workspace, { recursive: true });
				const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
				const harnesses: McpHarness[] = [];
				try {
					const killed = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(killed);
					await initialize(killed);
					await killed.waitForStderr(
						`warm side-channel listening at ${bound}\n`,
					);
					await killed.kill();
					fs.chmodSync(bound, 0o000);
					const judged = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(judged);
					await initialize(judged);
					await judged.waitForStderr("[pi-lens-mcp] warm side-channel ");
					// The mode, not the inode: an unlinked file's inode number can
					// come back for the socket bound in its place (seen on this path).
					expect(
						fs.lstatSync(bound).mode & 0o777,
						"the unjudged socket was replaced",
					).toBe(0);
					expect(judged.stderrText()).toContain(
						`warm side-channel not bound: ${bound} is held (listener probe: indeterminate)`,
					);
					expect(
						(await health(judged, 2)).degradations.filter(
							(group) => group.kind === "mcp-warm-socket-held",
						),
					).toMatchObject([
						{
							count: 1,
							latestReasons: [
								{ subject: bound, reason: "listener probe: indeterminate" },
							],
						},
					]);
				} finally {
					try {
						fs.chmodSync(bound, 0o600);
					} catch {
						// Already gone.
					}
					for (const harness of harnesses.reverse()) harness.dispose();
				}
			},
			90_000,
		);

		it("a start over a killed server's socket reclaims it only under the claim lock", async () => {
			// Recurrence prevented (#5995 review F1): two starts over one stale
			// file both dialed it dead, both unlinked and both bound (3 of 60
			// runs), and the orphan's clean exit removed the live server's file.
			// Holding the claim lock here stands for the other starter mid-claim.
			const { tmpDir } = setupTestEnvironment("pi-lens-own-");
			const workspace = path.join(tmpDir, "ws");
			fs.mkdirSync(workspace, { recursive: true });
			const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
			const harnesses: McpHarness[] = [];
			try {
				const killed = new McpHarness({ developerTools: true, cwd: workspace });
				harnesses.push(killed);
				await initialize(killed);
				await killed.waitForStderr(`warm side-channel listening at ${bound}\n`);
				await killed.kill();
				expect(await connectOutcome(bound)).toBe("ECONNREFUSED");

				const locked = await withIpcClaimLock(bound, async () => {
					const waiting = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(waiting);
					await initialize(waiting);
					await waiting.waitForStderr("[pi-lens-mcp] warm side-channel ");
					return waiting;
				});
				expect(locked.held).toBe(true);
				const waiting = locked.held ? locked.value : undefined;
				expect(waiting?.stderrText()).toContain(
					`warm side-channel not bound: ${bound} is held (claim lock busy)`,
				);
				// The stale file is untouched: nothing was unlinked or bound.
				expect(await connectOutcome(bound)).toBe("ECONNREFUSED");
				expect(
					(await health(waiting as McpHarness, 2)).degradations.filter(
						(group) => group.kind === "mcp-warm-socket-held",
					),
				).toMatchObject([
					{
						count: 1,
						latestReasons: [{ subject: bound, reason: "claim lock busy" }],
					},
				]);

				// With the lock free, the next start reclaims the stale file.
				const next = new McpHarness({ developerTools: true, cwd: workspace });
				harnesses.push(next);
				await initialize(next);
				await next.waitForStderr(`warm side-channel listening at ${bound}\n`);
				expect(await connectOutcome(bound)).toBe("connected");
			} finally {
				for (const harness of harnesses.reverse()) harness.dispose();
			}
		}, 90_000);

		// Recurrence prevented (#5995 verify V1): the claim lock had one fixed name
		// in the shared socket directory, so on a host where users share /tmp the
		// first user's 0755 lock directory refused every other user's server
		// (EACCES) and that server never bound even a free socket. An unwritable
		// directory stands for another user's; root ignores the mode bits.
		it.skipIf(process.getuid?.() === 0 || !canPlaceSockOnlyCut)(
			"another user's claim lock directory does not stop a server binding a free socket",
			async () => {
				const { tmpDir } = setupTestEnvironment("pi-lens-own-");
				const workspace = path.join(tmpDir, "ws");
				fs.mkdirSync(workspace, { recursive: true });
				// Its own socket directory: the shared one holds every other case's
				// lock directory, and an unwritable one there would reach them.
				const socketDir = tmpRootOfLength(minTmpRootLength());
				vi.stubEnv("TMPDIR", socketDir);
				const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
				const uid = process.getuid?.() ?? 0;
				// The fixed name the first release candidate used, and the
				// directory a peer user's own server leaves.
				const foreign = [
					"pi-lens-mcp-claim.locks",
					`pi-lens-mcp-claim-${uid + 1}.locks`,
				].map((name) => path.join(socketDir, name));
				for (const dir of foreign) fs.mkdirSync(dir, { mode: 0o555 });
				const harnesses: McpHarness[] = [];
				try {
					const server = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(server);
					await initialize(server);
					await server.waitForStderr(
						`warm side-channel listening at ${bound}\n`,
					);
					expect(await connectOutcome(bound)).toBe("connected");
					// The server took its own user's lock rather than falling back to
					// the lockless bind, so the other users' directories played no part.
					expect(server.stderrText()).not.toContain("without the lock");
					expect(
						(await health(server, 2)).degradations.filter(
							(group) => group.kind === "mcp-warm-socket-held",
						),
					).toEqual([]);
				} finally {
					for (const dir of foreign) fs.chmodSync(dir, 0o755);
					for (const harness of harnesses.reverse()) harness.dispose();
					vi.unstubAllEnvs();
				}
			},
			90_000,
		);

		// Recurrence prevented (#5995 verify V1): a lock that cannot be written at
		// all (EACCES, EROFS) is not contention, so the server binds a free socket
		// as r1 did and records why the lock was skipped.
		it.skipIf(process.getuid?.() === 0 || !canPlaceSockOnlyCut)(
			"a claim lock that cannot be written still binds a free socket and records the failure",
			async () => {
				const { tmpDir } = setupTestEnvironment("pi-lens-own-");
				const workspace = path.join(tmpDir, "ws");
				fs.mkdirSync(workspace, { recursive: true });
				const socketDir = tmpRootOfLength(minTmpRootLength());
				vi.stubEnv("TMPDIR", socketDir);
				const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
				const lockDir = `${ipcClaimLockPath(bound)}s`;
				fs.mkdirSync(lockDir, { mode: 0o555 });
				const harnesses: McpHarness[] = [];
				try {
					const server = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(server);
					await initialize(server);
					await server.waitForStderr(
						`warm side-channel listening at ${bound}\n`,
					);
					expect(await connectOutcome(bound)).toBe("connected");
					expect(server.stderrText()).toContain(
						"warm side-channel runs without the lock (claim lock failed: EACCES) and binds only a free socket",
					);
					expect(
						(await health(server, 2)).degradations.filter(
							(group) => group.kind === "mcp-warm-socket-held",
						),
					).toMatchObject([
						{
							count: 1,
							latestReasons: [
								{ subject: bound, reason: "claim lock failed: EACCES" },
							],
						},
					]);
				} finally {
					fs.chmodSync(lockDir, 0o755);
					for (const harness of harnesses.reverse()) harness.dispose();
					vi.unstubAllEnvs();
				}
			},
			90_000,
		);

		// Recurrence prevented (#5995 verify r3 F1): a server whose claim lock
		// was refused reclaimed a killed server's file without the lock, so two
		// such starters both dialed it dead, both unlinked and both bound (6 of
		// 60 runs), and the first one's exit removed the other's live socket.
		// Without the lock a server only listens on a free path.
		it.skipIf(process.getuid?.() === 0 || !canPlaceSockOnlyCut)(
			"a claim lock that cannot be written leaves a killed server's socket unreclaimed",
			async () => {
				const { tmpDir } = setupTestEnvironment("pi-lens-own-");
				const workspace = path.join(tmpDir, "ws");
				fs.mkdirSync(workspace, { recursive: true });
				const socketDir = tmpRootOfLength(minTmpRootLength());
				vi.stubEnv("TMPDIR", socketDir);
				const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
				const lockDir = `${ipcClaimLockPath(bound)}s`;
				const harnesses: McpHarness[] = [];
				try {
					const killed = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(killed);
					await initialize(killed);
					await killed.waitForStderr(
						`warm side-channel listening at ${bound}\n`,
					);
					await killed.kill();
					expect(await connectOutcome(bound)).toBe("ECONNREFUSED");
					fs.mkdirSync(lockDir, { recursive: true });
					fs.chmodSync(lockDir, 0o555);

					const server = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(server);
					await initialize(server);
					// Either outcome line; the loser's wait settles quietly.
					const outcome = (text: string) =>
						server.waitForStderr(text).then(
							() => text,
							() => undefined,
						);
					await Promise.race([
						outcome("warm side-channel listening at"),
						outcome("IPC listener unavailable: "),
					]);
					expect(server.stderrText()).not.toContain(
						"warm side-channel listening at",
					);
					expect(server.stderrText()).toContain(
						"IPC listener unavailable: Error: listen EADDRINUSE",
					);
					// The stale file is still the killed server's: nothing unlinked or
					// bound it.
					expect(await connectOutcome(bound)).toBe("ECONNREFUSED");
					expect(
						(await health(server, 2)).degradations.filter(
							(group) => group.kind === "mcp-warm-socket-held",
						),
					).toMatchObject([
						{
							count: 1,
							latestReasons: [
								{
									subject: bound,
									reason:
										"claim lock failed: EACCES; the socket is taken and is not reclaimed without the lock",
								},
							],
						},
					]);
				} finally {
					if (fs.existsSync(lockDir)) fs.chmodSync(lockDir, 0o755);
					for (const harness of harnesses.reverse()) harness.dispose();
					vi.unstubAllEnvs();
				}
			},
			90_000,
		);

		// Recurrence prevented (#5995 r4 F7, CodeRabbit CDUel): a lockless server
		// whose listen failed for a reason other than a taken name (an unwritable
		// socket directory) recorded the bare `claim lock failed: EACCES`, the
		// reason that names a server which bound a free socket.
		it.skipIf(process.getuid?.() === 0 || !canPlaceSockOnlyCut)(
			"a lockless server whose listen fails records the listen failure in its reason",
			async () => {
				const { tmpDir } = setupTestEnvironment("pi-lens-own-");
				const workspace = path.join(tmpDir, "ws");
				fs.mkdirSync(workspace, { recursive: true });
				const socketDir = tmpRootOfLength(minTmpRootLength());
				// The stub only derives the server's names; the harness itself keeps
				// the test's own TMPDIR.
				vi.stubEnv("TMPDIR", socketDir);
				let bound: string;
				try {
					bound = boundUnixSocketPath(ipcPathForCwd(workspace));
				} finally {
					vi.unstubAllEnvs();
				}
				const lockDir = `${ipcClaimLockPath(bound)}s`;
				fs.mkdirSync(lockDir, { mode: 0o555 });
				// A directory nobody can bind in: the lock and the listen both fail.
				// Only the server's TMPDIR is cut off; the harness keeps writing to
				// the test's own.
				fs.chmodSync(socketDir, 0o555);
				const harnesses: McpHarness[] = [];
				try {
					const server = new McpHarness({
						developerTools: true,
						cwd: workspace,
						env: { TMPDIR: socketDir },
					});
					harnesses.push(server);
					await initialize(server);
					await server.waitForStderr("IPC listener unavailable: ");
					expect(
						(await health(server, 2)).degradations.filter(
							(group) => group.kind === "mcp-warm-socket-held",
						),
					).toMatchObject([
						{
							count: 1,
							latestReasons: [
								{
									subject: bound,
									reason: "claim lock failed: EACCES; listen failed: EACCES",
								},
							],
						},
					]);
				} finally {
					fs.chmodSync(socketDir, 0o755);
					fs.chmodSync(lockDir, 0o755);
					for (const harness of harnesses.reverse()) harness.dispose();
				}
			},
			90_000,
		);

		// Recurrence prevented (#5995 r4 F8, a CodeRabbit thread): a name the server
		// could not reclaim (a regular file, a socket it cannot unlink) failed
		// the re-listen with EADDRINUSE and left pilens_health with no
		// mcp-warm-socket-held line, though the server runs without its
		// side-channel exactly as a held-endpoint server does.
		it.skipIf(!canPlaceSockOnlyCut)(
			"a taken name the server cannot reclaim is recorded as held",
			async () => {
				const { tmpDir } = setupTestEnvironment("pi-lens-own-");
				const workspace = path.join(tmpDir, "ws");
				fs.mkdirSync(workspace, { recursive: true });
				const socketDir = tmpRootOfLength(minTmpRootLength());
				vi.stubEnv("TMPDIR", socketDir);
				const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
				fs.writeFileSync(bound, "not a socket");
				const harnesses: McpHarness[] = [];
				try {
					const server = new McpHarness({
						developerTools: true,
						cwd: workspace,
					});
					harnesses.push(server);
					await initialize(server);
					await server.waitForStderr("IPC listener unavailable: ");
					expect(fs.lstatSync(bound).isFile()).toBe(true);
					expect(
						(await health(server, 2)).degradations.filter(
							(group) => group.kind === "mcp-warm-socket-held",
						),
					).toMatchObject([
						{
							count: 1,
							latestReasons: [
								{
									subject: bound,
									reason: "listener probe: dead; re-listen failed: EADDRINUSE",
								},
							],
						},
					]);
				} finally {
					for (const harness of harnesses.reverse()) harness.dispose();
					vi.unstubAllEnvs();
				}
			},
			90_000,
		);

		it("a server's clean exit leaves a socket file it did not bind", async () => {
			// Recurrence prevented (#5995 review F1): `ipc.close()` unlinks the
			// bound path by name, so a server whose file had been replaced (the
			// orphan of a double bind, or a lockless older starter) removed the
			// live replacement on exit.
			const { tmpDir } = setupTestEnvironment("pi-lens-own-");
			const workspace = path.join(tmpDir, "ws");
			fs.mkdirSync(workspace, { recursive: true });
			const bound = boundUnixSocketPath(ipcPathForCwd(workspace));
			const replacement = net.createServer((socket) => socket.destroy());
			const harnesses: McpHarness[] = [];
			try {
				const server = new McpHarness({ developerTools: true, cwd: workspace });
				harnesses.push(server);
				await initialize(server);
				await server.waitForStderr(`warm side-channel listening at ${bound}\n`);
				// Another starter unlinks the server's file and binds its own.
				fs.unlinkSync(bound);
				await new Promise<void>((resolve) =>
					replacement.listen(bound, resolve),
				);
				await server.closeInput();
				expect(
					fs.existsSync(bound),
					"the exiting server removed a file it did not bind",
				).toBe(true);
				expect(await connectOutcome(bound)).toBe("connected");
			} finally {
				for (const harness of harnesses.reverse()) harness.dispose();
				await new Promise<void>((resolve) =>
					replacement.close(() => resolve()),
				);
			}
		}, 90_000);
	},
);

// lane: windows-vitest — admitted in WINDOWS_LANE_ADMISSIONS, so the named-pipe
// branch below runs on a real Windows host (#5995 review F6).
// lane: Unit tests, every platform (no skipIf). The block above skips on win32
// and when the TMPDIR leaves no socket-name room, so the held-socket record
// (#5986) had no read-back that ran everywhere (the #4597 body check counts no
// skipped read). Here a live listener holds the endpoint a spawned server
// derives: a named pipe on win32 (no length limit), else a Unix socket whose
// path is RELATIVE to the working directory. The server child gets TMPDIR
// `.tmp/ps-<hex>` (the repo's gitignored scratch root, resolved against the
// cwd both processes share), so the name is about 40 bytes under any ambient
// TMPDIR, including the 95+ byte pre-push and prove-diff run dirs where an
// absolute path has no room.
describe("a server whose workspace endpoint is already held records it (#5986)", () => {
	it("keeps the live listener and reports mcp-warm-socket-held from pilens_health", async () => {
		const { tmpDir } = setupTestEnvironment("pi-lens-held-");
		const workspace = path.join(tmpDir, "ws");
		fs.mkdirSync(workspace, { recursive: true });
		const win32 = process.platform === "win32";
		const socketDir = path.join(
			".tmp",
			`ps-${crypto.randomBytes(3).toString("hex")}`,
		);
		const bound = win32
			? ipcPathForCwd(workspace)
			: path.join(socketDir, path.basename(ipcPathForCwd(workspace)));
		if (!win32) fs.mkdirSync(socketDir, { recursive: true });
		let reached = 0;
		const owner = net.createServer((socket) => {
			reached += 1;
			socket.destroy();
		});
		const harnesses: McpHarness[] = [];
		try {
			expect(
				boundUnixSocketKeepsIdentity(bound),
				`no socket-name room at ${bound}`,
			).toBe(true);
			// A foreign live listener at the derived name, standing in for the
			// session that started first.
			await new Promise<void>((resolve, reject) => {
				owner.once("error", reject);
				owner.listen(bound, resolve);
			});
			const second = new McpHarness({
				developerTools: true,
				cwd: workspace,
				env: win32 ? {} : { TMPDIR: socketDir },
			});
			harnesses.push(second);
			await initialize(second);
			await second.waitForStderr("[pi-lens-mcp] warm side-channel ");
			expect(second.stderrText()).toContain(
				`warm side-channel not bound: ${bound} is held (listener probe: live)`,
			);
			// The held path is the owner's: it still answers connects.
			expect(await connectOutcome(bound)).toBe("connected");
			const { degradations } = await health(second, 2);
			expect(
				degradations.filter((group) => group.kind === "mcp-warm-socket-held"),
			).toMatchObject([
				{
					count: 1,
					latestReasons: [{ subject: bound, reason: "listener probe: live" }],
				},
			]);
			// The server's own probe and ours both landed on the owner.
			expect(reached).toBeGreaterThanOrEqual(2);
			// Recurrence prevented (#5995 review F2): pilens_session_start resets
			// the degradation ledger, and the record vanished from health while
			// the server still had no socket.
			await second.request(3, "tools/call", {
				name: "pilens_session_start",
				arguments: {},
			});
			expect(
				(await health(second, 4)).degradations.filter(
					(group) => group.kind === "mcp-warm-socket-held",
				),
				"the held record was lost at session start",
			).toMatchObject([
				{
					count: 1,
					latestReasons: [{ subject: bound, reason: "listener probe: live" }],
				},
			]);
			// The same reset runs in the auto session start, which `initialize`
			// fires: initialize only once the server has recorded the held socket.
			const auto = new McpHarness({
				developerTools: true,
				cwd: workspace,
				env: {
					...(win32 ? {} : { TMPDIR: socketDir }),
					PI_LENS_MCP_AUTO_SESSION: "1",
				},
			});
			harnesses.push(auto);
			await auto.waitForStderr("[pi-lens-mcp] warm side-channel ");
			await initialize(auto);
			await auto.waitForStderr("[pi-lens-mcp] auto session_start ");
			expect(
				(await health(auto, 2)).degradations.filter(
					(group) => group.kind === "mcp-warm-socket-held",
				),
				"the held record was lost at the auto session start",
			).toMatchObject([
				{
					count: 1,
					latestReasons: [{ subject: bound, reason: "listener probe: live" }],
				},
			]);
		} finally {
			for (const harness of harnesses.reverse()) harness.dispose();
			(
				owner as net.Server & { closeAllConnections?: () => void }
			).closeAllConnections?.();
			await new Promise<void>((resolve) => owner.close(() => resolve()));
			if (!win32) fs.rmSync(socketDir, { recursive: true, force: true });
		}
	}, 90_000);
});
