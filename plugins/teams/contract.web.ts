// The teams plugin's names on the page: the monitor's side-entry token (`pikuka.teams.monitor`,
// `~side/pikuka.teams.monitor` in a session's area). Data only; the view ships in `web.tsx`.
import { plugin } from "@earendil-works/pi-roam/v1/web";

/** The plugin's names on the page. */
const teamsWeb = plugin("pikuka.teams");

/**
 * The Pikuka Monitor, a side entry of a session's area (`~side/pikuka.teams.monitor`): the session's lead
 * and its Teams workers (the session's subagents) live, read from the session's agent thing on the server.
 * Opened from the area's "+" menu; opens a worker's conversation with the host's own opener.
 */
export const MonitorPane = teamsWeb.sidePart<undefined>("monitor");
