// The monitor's pure mapping from a conversation's reported run to what it shows. No page, no React:
// the runtime test reads these directly against live workers (tests/monitor-runtime.test.ts).

import { NO_TIME } from "@earendil-works/pi-roam/v1";
import type { ConversationInfo, SubagentRow } from "@earendil-works/pi-roam/v1/sessions";

/** The Teams worktree's own temp folder prefix (`worker.ts`); a location carrying it marks a worktree. */
export const WORKTREE_PREFIX = "pikuka-teams-";

/** A conversation's state, by its reported run alone: "finished" says the run ended, never that the task succeeded. */
export type State = "starting" | "working" | "finished" | "failed" | "stopped";

/** The state of a conversation's reported `run` (see `State`). */
export function stateOf(row: ConversationInfo): State {
	switch (row.run.kind) {
		case "busy":
			return "working";
		case "failed":
			return "failed";
		case "stopped":
			return "stopped";
		case "idle":
			return row.lastActivityAt === NO_TIME ? "starting" : "finished";
	}
}

/** Workers in the page's order: working ones first, then the newest activity first. */
export function byWork(rows: readonly SubagentRow[]): readonly SubagentRow[] {
	return rows.toSorted((a, b) => {
		const busy = Number(b.run.kind === "busy") - Number(a.run.kind === "busy");
		return busy !== 0 ? busy : b.lastActivityAt - a.lastActivityAt;
	});
}

/** A folder's last segment, on either path separator. */
export function folderName(folder: string): string {
	const parts = folder.split(/[\\/]/).filter((part) => part !== "");
	return parts[parts.length - 1] ?? folder;
}
