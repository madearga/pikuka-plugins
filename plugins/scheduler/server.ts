// The pikuka.scheduler plugin on the server: the alarm kind backed by a versioned value per alarm
// (its text, due time and status, `thingValue` — the store of record, versioned like every stored value).
// Every status change is one `update` of that value (one transaction), so a delivery is claimed once and
// a cancel cannot race a claim. The make is checked against the clock (fail closed).
import { defineFacet, EpochMs, invalid, obj, str } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ALARM_HORIZON_MS, ALARM_MAX, AlarmKind, type AlarmStatus, STATUS } from "./contract.ts";
import { messages } from "./messages.ts";
import { schedulerPlugin } from "./plugin.ts";

/** An alarm's state, a value per alarm. Named apart from the kind: a kind and a value of one plugin can't share a name. */
const AlarmValue = schedulerPlugin.thingValue(AlarmKind, "state", {
	version: 1,
	schema: obj({ text: str({ max: ALARM_MAX }), dueAt: EpochMs, status: STATUS }),
	empty: { text: "", dueAt: 0, status: "cancelled" },
});

export default defineFacet((host, _self) => {
	thingServer(host, AlarmKind, {
		values: [AlarmValue],
		implement: ({ thing, self }) => {
			const state = AlarmValue.at(self, thing);
			const now = () => state.value.value;
			return {
				text: () => self.derive([state.value], ([value]) => value.text),
				dueAt: () => self.derive([state.value], ([value]) => value.dueAt as EpochMs),
				status: () => self.derive([state.value], ([value]) => value.status as AlarmStatus),
				cancelAlarm: async (_args, ctx) => {
					await state.update(
						(value) => (value.status === "scheduled" ? { ...value, status: "cancelled" } : value),
						ctx,
					);
					return { status: now().status as AlarmStatus };
				},
				deliverClaim: async (_args, ctx) => {
					await state.update(
						(value) => (value.status === "scheduled" ? { ...value, status: "delivering" } : value),
						ctx,
					);
					return { status: now().status as AlarmStatus };
				},
				deliverFinish: async ({ blocked }, ctx) => {
					await state.update(
						(value) =>
							value.status === "delivering" ? { ...value, status: blocked ? "blocked" : "fired" } : value,
						ctx,
					);
					return { status: now().status as AlarmStatus };
				},
			};
		},
		/** An alarm made with its text starts scheduled; the make is checked against the clock (fail closed). */
		making: async ({ thing, input }, ctx) => {
			const now = Date.now();
			if (input.dueAt <= now) {
				throw invalid("args", "pikuka.scheduler: the alarm time is in the past", {
					message: messages.message("pastDue"),
				});
			}
			if (input.dueAt > now + ALARM_HORIZON_MS) {
				throw invalid("args", "pikuka.scheduler: the alarm time is more than a week ahead", {
					message: messages.message("tooFar"),
				});
			}
			await AlarmValue.start(thing, { text: input.text, dueAt: input.dueAt, status: "scheduled" }, ctx);
		},
	});
});
