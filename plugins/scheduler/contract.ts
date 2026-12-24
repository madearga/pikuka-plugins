// The `pikuka.scheduler.alarm` thing: one one-shot alarm, bound to the session that made it.
// Data only: every facet imports it. The status lives in a versioned value per alarm (`server.ts`); the wake task
// (`tasks.ts`) claims a delivery with Deliver and finishes it, so a claim is won once.
import {
	bool,
	EpochMs,
	editor,
	type IdOf,
	method,
	obj,
	oneOf,
	opt,
	participant,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { schedulerPlugin } from "./plugin.ts";

/** The longest alarm text, in characters. */
export const ALARM_MAX = 500;

/** How far ahead an alarm may be set, in milliseconds (a week). */
export const ALARM_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

/** An alarm's status: scheduled → delivering → fired | cancelled | blocked. */
export type AlarmStatus = "scheduled" | "delivering" | "fired" | "cancelled" | "blocked";
export const STATUS = oneOf("scheduled", "delivering", "fired", "cancelled", "blocked");

/** One alarm: its text, its due time, its status. The session's agents make one; Cancel cancels it. */
export const AlarmKind = schedulerPlugin.thing("alarm", {
	version: 1,
	make: { atLeast: editor },
	state: { text: str({ max: ALARM_MAX }), dueAt: EpochMs, status: STATUS },
	methods: {
		/** Cancels this alarm: nothing is delivered at its due time. */
		cancelAlarm: method(obj({}), obj({ status: STATUS })),
		/** Claims the delivery (scheduled → delivering); answers the status after the claim. */
		deliverClaim: method(obj({}), obj({ status: STATUS })),
		/** Finishes the delivery: fired when it was placed, blocked when the due-time check refused it. */
		deliverFinish: method(obj({ blocked: opt(bool()) }), obj({ status: STATUS })),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["text", "dueAt", "status"], atLeast: viewer },
		cancel: { label: messages.message("tickCancel"), gives: ["cancelAlarm"], atLeast: participant },
		// The wake task alone delivers: the session's agents, never a person.
		deliver: {
			label: messages.message("tickDeliver"),
			gives: ["deliverClaim", "deliverFinish"],
			atLeast: participant,
			for: "agents",
		},
	},
	input: obj({ text: str({ min: 1, max: ALARM_MAX }), dueAt: EpochMs }),
});

/** An alarm's id. */
export type AlarmId = IdOf<typeof AlarmKind>;
export const AlarmId = str<AlarmId>();

/** What scheduling answers the caller, data only. */
export const ScheduledAnswer = {
	thing: AlarmId,
	task: str(),
	dueAt: EpochMs,
};

/** One alarm as the `list` tool answers it, data only. */
export type AlarmRow = {
	thing: string;
	name: string;
	text: string;
	dueAt: number;
	status: string;
};
