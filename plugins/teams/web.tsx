// The teams plugin on the page: the Pikuka Monitor, a read-only side entry of a session's area showing the
// session's lead and its Teams workers live (the subagents the team tool started). Data comes from the
// session's agent thing on the server; opening a worker uses the host's own opener. No tool, no Settings,
// no mutation of its own.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { MonitoringIcon } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { MonitorPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { MonitorView } from "./monitor.tsx";

export default defineFacet((_host, self) => {
	self.contribute(SessionParts, [
		sidePart({
			token: MonitorPane,
			title: messages.message("monitorTitle"),
			icon: MonitoringIcon,
			component: MonitorView,
		}),
	]);
	self.contribute(Translations, messages.translations);
});
