// The agent's scheduler tools (`pikuka.scheduler.alarm`'s namespace, behind code mode): `schedule`, `list`, `cancel`.
// Scheduling makes the alarm thing as the session's agents (the kind's make checked as them) and starts its wake
// task in the calling conversation, kept over a restart (`abandonOnRestart: false`); a task that fails to start
// cancels the alarm back out, so no alarm is left armed that never fires. Listing reads the session's alarms through
// the things layer's own list. Cancelling goes through the kind's `cancelAlarm` (Cancel tick), so the due-time
// delivery refuses a cancelled alarm on its own.

import {
	arr,
	bool,
	type Context,
	EpochMs,
	int,
	invalid,
	obj,
	opt,
	str,
	ThingsList,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	makeAsAgents,
	type SessionObjects,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ALARM_HORIZON_MS, AlarmId, AlarmKind, type AlarmRow, ScheduledAnswer } from "./contract.ts";
import { AlarmTask, type AlarmTaskInput } from "./tasks.ts";

/** The tools' answer schemas, data only. */
const Listed = obj({
	alarms: arr(obj({ thing: str(), name: str(), text: str(), dueAt: EpochMs, status: str() })),
});
const Cancelled = obj({ cancelled: bool(), status: str() });

/** The session's alarms: schedule, list and cancel. */
export function alarmTools({ here }: { here: SessionObjects["here"] }) {
	return [schedule(here), list(here), cancel(here)];
}

/** `pikuka__scheduler__alarm__schedule`: one wake-up message in this conversation at a time. */
function schedule(here: SessionObjects["here"]) {
	return defineTool({
		name: "schedule",
		description:
			"Schedules a one-shot alarm in this conversation: at the due time a wake-up message from the scheduler " +
			"plugin is placed into this conversation and the session wakes to read it. Give `inSeconds` (preferred) or " +
			"`dueAt` (epoch milliseconds); at most a week ahead. The alarm is bound to this session.",
		parameters: obj({ text: str({ min: 1 }), inSeconds: opt(int()), dueAt: opt(EpochMs) }),
		structuredOutputSchema: ScheduledAnswer,
		execute: async ({ text, inSeconds, dueAt }, api, context) => {
			const at = dueAt ?? (inSeconds === undefined ? undefined : Date.now() + inSeconds * 1000);
			if (at === undefined) throw invalid("args", "pikuka.scheduler: give `inSeconds` or `dueAt`");
			if (at <= Date.now()) throw invalid("args", "pikuka.scheduler: the alarm time is in the past");
			if (at > Date.now() + ALARM_HORIZON_MS)
				throw invalid("args", "pikuka.scheduler: the alarm time is more than a week ahead");
			const made = await chord(
				(ctx) =>
					makeAsAgents(
						here,
						undefined,
						AlarmKind,
						{ name: nameOf(text, at), input: { text, dueAt: at as EpochMs } },
						ctx,
					),
				context,
			);
			const input: AlarmTaskInput = {
				alarm: made,
				workspace: here.info.value.workspace,
				conversation: api.conversationId,
				text,
				dueAt: at,
			};
			try {
				const task = String(
					await api.commit(
						(tx) =>
							tx.createTask(AlarmTask, input, {
								ownership: { kind: "conversation" },
								conversationId: api.conversationId,
								background: true,
								// A tool call does not resume after a restart; its alarm's wake task must.
								abandonOnRestart: false,
							}),
						context,
					),
				);
				return answered({ thing: made, task, dueAt: at as EpochMs });
			} catch (error) {
				// No timer, no alarm: cancel the thing back out, so nothing is left armed that never fires.
				await cancelQuietly(made, context);
				throw error;
			}
		},
	});
}

/** `pikuka__scheduler__alarm__list`: this session's alarms, earliest due first. */
function list(here: SessionObjects["here"]) {
	return defineTool({
		name: "list",
		description: "Lists this session's alarms: each with its thing id, name, text, due time and status.",
		parameters: obj({}),
		structuredOutputSchema: Listed,
		execute: async (_args, _api, context) => {
			const rows = await alarms(here, context);
			return answered({ alarms: rows });
		},
	});
}

/** `pikuka__scheduler__alarm__cancel`: cancels one of this session's alarms by its thing id. */
function cancel(here: SessionObjects["here"]) {
	return defineTool({
		name: "cancel",
		description:
			"Cancels one of this session's alarms by its thing id (`list` answers them). A fired or cancelled alarm cannot be cancelled again.",
		parameters: obj({ alarm: AlarmId }),
		structuredOutputSchema: Cancelled,
		execute: async ({ alarm }, _api, context) => {
			const outcome = await chord(async (ctx) => {
				const read = withTicks(
					await ctx.get(AlarmKind.contract, { workspace: here.info.value.workspace, thing: alarm }),
					"read",
				);
				if (read === undefined) return { cancelled: false, status: "gone" };
				const before = read.status.value;
				if (before !== "scheduled") return { cancelled: false, status: before };
				const ref = await getThingWith(AlarmKind, alarm, "cancel", ctx);
				const after = await ref.cancelAlarm({}, ctx);
				return { cancelled: true, status: after.status };
			}, context);
			return answered(outcome);
		},
	});
}

/** The session's alarms, each read as the session's agents (Read), earliest due first. */
async function alarms(here: SessionObjects["here"], context: Context): Promise<AlarmRow[]> {
	try {
		return await chord(async (ctx) => {
			const things = await ctx.get(ThingsList, {
				workspace: here.info.value.workspace,
				kind: AlarmKind.name,
				// Only alarms that live in this session's workspace, never ones coming down from above.
				from: "here",
			});
			const listed = await until(things.list, (now) => Array.isArray(now?.rows), ctx);
			const rows: { thing: AlarmId; name: string }[] = listed.rows.map((row: { thing: string; name: string }) => ({
				thing: row.thing as AlarmId,
				name: row.name,
			}));
			const alarms: AlarmRow[] = [];
			for (const row of rows) {
				const read = withTicks(
					await ctx.get(AlarmKind.contract, { workspace: here.info.value.workspace, thing: row.thing }),
					"read",
				);
				if (read === undefined) continue;
				alarms.push({
					thing: row.thing,
					name: row.name,
					text: read.text.value,
					dueAt: read.dueAt.value,
					status: read.status.value,
				});
			}
			return alarms.sort((a, b) => a.dueAt - b.dueAt);
		}, context);
	} catch {
		// The place unread (the session gone): no alarms.
		return [];
	}
}

/** Cancels a just-made alarm back out when its task could not start (best effort). */
async function cancelQuietly(alarm: AlarmId, context: Context): Promise<void> {
	try {
		await chord(async (ctx) => {
			const ref = await getThingWith(AlarmKind, alarm, "cancel", ctx);
			await ref.cancelAlarm({}, ctx);
		}, context);
	} catch {
		// Best effort: the wake task's absence is the real failure, already reported by the throw.
	}
}

/** An alarm thing's name: the text's first words and the due time, so a list reads it. */
function nameOf(text: string, at: number): string {
	const words = text.replace(/\s+/g, " ").trim().split(" ").slice(0, 6).join(" ");
	return `${words} (${new Date(at).toISOString()})`.slice(0, 120);
}
