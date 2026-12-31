/**
 * The one silence gate of `LSPService.touchFile`: a touch whose diagnostics
 * wait lapsed asks here whether its silent primaries may read clean.
 *
 * Kept free of session-local state like its neighbours (#822): the cascade
 * tier and the capability read arrive as callbacks.
 */

import type { SpawnedServer } from "../client-registry.js";
import type { LSPTouchClientScope } from "../index.js";
import type { LSPCapabilitySnapshot } from "./capability-snapshot.js";
import {
	classifyCascadeWaitTier,
	classifyServerWaitTier,
	judgeSilence,
	type SilentServer,
} from "./classification.js";
import { getStrategy } from "./strategies.js";

type Snapshots = LSPCapabilitySnapshot[];

const capabilitiesOf = (id: string, snapshots: Snapshots) =>
	snapshots.find(({ serverId }) => serverId === id);

/** What the gate reads of the touch whose wait lapsed. */
export interface LapsedTouch<Entry extends SpawnedServer> {
	clientScope: LSPTouchClientScope;
	filePath: string;
	/** The touch's non-auxiliary servers. */
	primaries: readonly Entry[];
	/** The server's store holds an answer for the file from after the send. */
	answered: (entry: Entry) => boolean;
	/** The queue dropped the send (#3481), so the server lacks these bytes. */
	superseded: (entry: Entry) => boolean;
	/** The server can be asked and did not answer (#6547). */
	onlyAskSettles: (entry: Entry) => boolean;
	snapshots: () => Promise<Snapshots>;
	/** The cascade lane's tier for the file: `command-pull` when it can be asked. */
	cascadeTier: (snapshots: Snapshots) => string;
	/** The facts `judgeSilence` reads, given the tier this gate decided. */
	silentServerOf: (
		entry: Entry,
		tier3Silent: boolean,
		capabilities: LSPCapabilitySnapshot | undefined,
	) => SilentServer;
}

/** Where the scopes differ; `judgeSilence` holds everything they share. */
interface ScopeRule {
	/** The servers whose silence is in question. None: the gate confirms nothing. */
	outstanding: <Entry extends SpawnedServer>(
		entry: Entry,
		touch: LapsedTouch<Entry>,
	) => boolean;
	/** Whether silence is how this server reports a clean file. */
	silentWhenClean: <Entry extends SpawnedServer>(
		entry: Entry,
		capabilities: LSPCapabilitySnapshot | undefined,
		snapshots: Snapshots,
		touch: LapsedTouch<Entry>,
	) => boolean;
}

const SCOPE_RULES: Record<LSPTouchClientScope, ScopeRule> = {
	// A sweep can hold several primaries, so each is read on its own capabilities.
	all: {
		outstanding: (entry, touch) => !touch.answered(entry),
		silentWhenClean: (entry, capabilities, _snapshots, touch) =>
			!touch.onlyAskSettles(entry) &&
			classifyServerWaitTier(entry.client.serverId, capabilities) ===
				"tier3-silent",
	},
	// Every edit. A cold TypeScript project load can outlast this budget, so the
	// cascade tier decides: a server that can still be asked is never confirmed.
	"with-auxiliary": {
		// #5775 F7: silence about bytes a server never got is no answer.
		outstanding: (entry, touch) =>
			!touch.superseded(entry) && !touch.answered(entry),
		silentWhenClean: (_entry, _capabilities, snapshots, touch) =>
			touch.cascadeTier(snapshots) === "tier3-silent",
	},
	// One server, asked after the last tsserver request. Any server that
	// publishes on clean is out before the check, so its refusal is not recorded.
	primary: {
		outstanding: ({ client }) =>
			getStrategy(client.serverId, client.getLaunchVariant?.())
				.silentOnClean === true,
		silentWhenClean: (_entry, _capabilities, snapshots, touch) =>
			classifyCascadeWaitTier(
				// Its service argument is for call-site typing; nothing reads it.
				{ getCapabilitySnapshots: touch.snapshots },
				touch.filePath,
				snapshots,
			) === "tier3-silent",
	},
};

/**
 * The ids of the servers whose silence reads clean, or `undefined` when the
 * touch stays inconclusive. A check that throws confirms nothing.
 */
export async function confirmSilence<Entry extends SpawnedServer>(
	touch: LapsedTouch<Entry>,
): Promise<string[] | undefined> {
	const rule = SCOPE_RULES[touch.clientScope];
	try {
		const outstanding = touch.primaries.filter((entry) =>
			rule.outstanding(entry, touch),
		);
		if (outstanding.length === 0) return undefined;
		const snapshots = await touch.snapshots();
		const silent = outstanding.map((entry) => {
			const capabilities = capabilitiesOf(entry.client.serverId, snapshots);
			return touch.silentServerOf(
				entry,
				rule.silentWhenClean(entry, capabilities, snapshots, touch),
				capabilities,
			);
		});
		return (await judgeSilence(silent))
			? outstanding.map((entry) => entry.client.serverId)
			: undefined;
	} catch {
		// none: the touch is already inconclusive and stays so.
		return undefined;
	}
}
