// The pikuka.scheduler plugin on a session's worker: the agents' schedule, list and cancel tools
// (`thingTools`, installed while the session's objects are live), and the alarm's wake task always installed
// (the extension's tasks), so a pending alarm resumes after a restart and fires even where the tools are not called.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { AlarmKind } from "./contract.ts";
import { schedulerPlugin } from "./plugin.ts";
import { AlarmTask } from "./tasks.ts";
import { alarmTools } from "./tools.ts";

export default defineFacet((_host, self) => {
	// The wake task in every conversation, given the tools or not: a pending alarm resumes after a restart.
	self.contribute(HarnessPlugins, [defineExtension({ name: schedulerPlugin.id("tasks"), tasks: [AlarmTask] })]);
	thingTools(self, AlarmKind, {
		description: "Scheduler: one-shot alarms bound to this session, firing a wake-up message into this conversation.",
		tools: ({ here }) => alarmTools({ here }),
	});
});
