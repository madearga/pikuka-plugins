// The alarm's Durable task (`pikuka.scheduler.alarm`'s wake task): sleeps until the due time, then re-checks access
// and places the wake message into the conversation that scheduled the alarm. Always installed (the worker facet's
// extension), so a pending alarm resumes after a restart: the reporter hands the sleep's deadline to the server, and
// the start pass starts the session for it. The delivery is claimed in the alarm's one status transaction before
// anything is placed, and the placement carries the task's request id, so a replay after a crash is admitted once:
// no second message. Every refusal at the due time is fail closed: the alarm is marked `blocked`, nothing is sent.
import type { Context } from "@earendil-works/pi-roam/v1";
import { type ConversationId, chord, defineTask, type TaskRuntime } from "@earendil-works/pi-roam/v1/worker";
import { getThingWith } from "@earendil-works/pi-roam/v1/worker/harness";
import { type AlarmId, AlarmKind } from "./contract.ts";
import { schedulerPlugin } from "./plugin.ts";

/** What scheduling a wake-up stores in the task. */
export type AlarmTaskInput = {
	readonly alarm: AlarmId;
	readonly workspace: string;
	readonly conversation: number;
	readonly text: string;
	readonly dueAt: number;
};

/** A task asleep until its due time, then delivering. */
export type AlarmTaskState = { readonly phase: "ring" } | { readonly phase: "deliver" };

/** The request id of a delivery: one task's message never passes for another's, and a replay is admitted once. */
export function requestIdOf(taskId: string): string {
	return `pikuka-scheduler:${taskId}`;
}

/** The alarm task's runtime for this plugin's state, result and no hooks. */
type AlarmRuntime = TaskRuntime<AlarmTaskInput, AlarmTaskState, null, object>;

/** The alarm's wake task: `ring` sleeps until the due time, `deliver` places the wake-up (or blocks it). */
export const AlarmTask = defineTask<AlarmTaskInput, AlarmTaskState, null>({
	name: schedulerPlugin.id("alarm"),
	version: 1,
	initial: () => ({ phase: "ring" }),
	phases: {
		ring: (task, runtime, context) => runtime.sleepUntil(task.input.dueAt, { phase: "deliver" }, context),
		deliver: (task, runtime, context) => deliver(task.input, runtime, context),
	},
	// An aborted alarm (its conversation closed or the task stopped): end the task; the thing keeps its own status.
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * The due-time delivery: the alarm still held with Deliver, the claim won in its one status transaction, and only
 * then the message into the conversation that scheduled the alarm. The hold with Deliver IS the permission check at
 * the due time: the things layer admits that open from the agents' current holds, so a removed alarm, a hidden one,
 * or a lost grant fails the open and the task sends nothing. A cancel, a gone conversation or a failed placement is
 * fail closed: `blocked`, nothing sent.
 */
async function deliver(input: AlarmTaskInput, runtime: AlarmRuntime, context: Context): Promise<void> {
	await placeWake(input, runtime, context);
	// Durable needs durable progress from every phase invocation: end the task after the delivery attempt, whether the
	// alarm fired, was cancelled, or the due-time check refused it.
	await runtime.commit(
		() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
		context,
	);
}

/** Claims and places the wake message (or marks the alarm blocked); returns without sending on any refusal. */
async function placeWake(input: AlarmTaskInput, runtime: AlarmRuntime, context: Context): Promise<void> {
	const { alarm, conversation, text } = input;
	// The delivery of this alarm, opened with Deliver inside each chord call (a cancel, a removal or a lost grant
	// stops it: the open then refuses, and the task ends without marking anything).
	const finish = (blockedFlag: boolean) =>
		chord(async (ctx) => {
			const ref = await getThingWith(AlarmKind, alarm, "deliver", ctx);
			return ref.deliverFinish({ blocked: blockedFlag }, ctx);
		}, context).catch(() => undefined);
	// The claim (one transaction, so a cancel cannot race it): after it, only `delivering` delivers.
	let claimed: { status: string };
	try {
		claimed = await chord(async (ctx) => {
			const ref = await getThingWith(AlarmKind, alarm, "deliver", ctx);
			return ref.deliverClaim({}, ctx);
		}, context);
	} catch {
		// The alarm is gone, hidden, or the agents no longer hold it: fail closed, nothing to mark.
		return;
	}
	if (claimed.status !== "delivering") return;

	// The conversation may have ended while the alarm slept: fail closed.
	const target = await runtime.conversation(conversation as ConversationId, context);
	if (target === undefined) {
		await finish(true);
		return;
	}
	try {
		await runtime.commit(async (tx) => {
			await target.admit(tx, {
				type: "input",
				content: [{ type: "text", text: `⏰ ${text}` }],
				whenBusy: "followUp",
				// One task's message never passes for another's; a replay is admitted once.
				requestId: requestIdOf(String(runtime.taskId)),
			});
		}, context);
	} catch {
		// Not placed (the conversation closed first, or the commit lost): blocked, nothing sent.
		await finish(true);
		return;
	}
	// Placed: mark it fired. A crash here replays the claim (it holds) and the admit (admitted once), then lands here.
	await finish(false);
}
