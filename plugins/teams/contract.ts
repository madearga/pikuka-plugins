// The tool kind that gives the `team` tool its namespace in every conversation of a session:
// `pikuka__teams__tools__team` (behind code mode). Data only.
import { teamsPlugin } from "./plugin.ts";

export const TeamToolsKind = teamsPlugin.thing("tools", {
	version: 1,
	state: {},
	ticks: {},
});
