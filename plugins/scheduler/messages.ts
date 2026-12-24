// The pikuka.scheduler plugin's texts people read: its ticks' labels, and its make refusals.

import { schedulerPlugin } from "./plugin.ts";

export const messages = schedulerPlugin.messages({
	en: {
		kindTitle: "Alarm",
		tickRead: "Read",
		tickCancel: "Cancel",
		tickDeliver: "Deliver",
		pastDue: "The alarm time is in the past.",
		tooFar: "The alarm time is more than a week ahead.",
	},
});
