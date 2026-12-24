// Behavior tests of the pikuka.scheduler plugin on a test server and a test harness (the faux test model): a short
// alarm fires into its conversation (the wake-up) and is marked fired, a cancelled alarm sends nothing at its due
// time, a pending alarm survives a worker restart and still fires, and an alarm whose thing is removed before it is
// due sends nothing (fail closed). No network, no paid model, no live Pi Roam data.
// Run: plugins/scheduler/test/run.sh
//
// The kind's tools sit behind code mode (a `KindTool` is a `CodeModeTool`): the faux model answers with the
// `codemode` tool, whose script calls the tools (`tools.<name>(args)`), so every call here is one script.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type ThingId,
	ThingsList,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	person,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { AlarmKind } from "../contract.ts";

const ROOT = resolve("plugins/scheduler");
const SCHEDULE = "pikuka__scheduler__alarm__schedule";
const CANCEL = "pikuka__scheduler__alarm__cancel";
const LIST = "pikuka__scheduler__alarm__list";

/** The alarm the tests schedule. */
const ALARM = "SCHED ping the wake-up";

let t: TestServer;
let h: TestHarness;

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
});

afterEach(async () => {
	await h?.close(context);
	await t?.close(context);
});

it("a short alarm fires once: the wake-up is placed into its conversation and the alarm is marked fired", async () => {
	let wakes = 0;
	const router = async (ctx: ModelContext) => {
		const last = lastUser(ctx);
		if (last.includes(ALARM)) {
			wakes++;
			return fauxAssistantMessage([fauxText("Alarm rang.")]);
		}
		if (last.includes("Wake me in two seconds.")) {
			if (!hasToolCallAfterLastUser(ctx))
				return fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 2 })], {
					stopReason: "toolUse",
				});
			return fauxAssistantMessage([fauxText("Set.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 120)}`);
	};
	h.respond(Array.from({ length: 6 }, () => router as any));
	await h.ask("Wake me in two seconds.", context);
	const thing = thingOfLastResult();
	assert.ok(thing, "the schedule script answered the alarm's thing id");
	await waited(
		() => alarmStatus(thing).then((status) => status === "fired"),
		"the alarm marked fired after its wake-up",
	);
	await sleep(1000);
	assert.equal(wakes, 1, "the wake-up reached the conversation exactly once");
	assert.equal(h.errors.length, 0, "no task faulted");
	console.log("SCHEDULER EVIDENCE fire: thing", thing, "fired; wakes", wakes);
});

it("a cancelled alarm sends nothing at its due time", async () => {
	h.respond([
		fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 4 })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Set.")]),
	]);
	await h.ask("Wake me in four seconds.", context);
	const thing = thingOfLastResult();
	assert.ok(thing, "the schedule script answered the alarm's thing id");
	h.respond([
		fauxAssistantMessage([codeCall(CANCEL, { alarm: thing as ThingId })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Cancelled.")]),
	]);
	await h.ask("Cancel that alarm.", context);
	assert.match(lastToolText(), /"cancelled":true/, "the cancel script answered cancelled");
	assert.equal(await alarmStatus(thing), "cancelled", "the alarm is cancelled");
	// Well past the due time: no wake-up was ever placed (no model request after the cancel ask ran).
	const runs = h.results().length;
	await sleep(6000);
	assert.equal(h.results().length, runs, "no run started after the cancelled alarm's due time");
	assert.equal(h.errors.length, 0, "no task faulted");
});

it("a pending alarm survives a worker restart and still fires", async () => {
	h.respond([
		fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 8 })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Set.")]),
		fauxAssistantMessage([fauxText("Alarm rang.")]),
	]);
	await h.ask("Wake me in eight seconds.", context);
	const thing = thingOfLastResult();
	assert.ok(thing, "the schedule script answered the alarm's thing id");
	assert.equal(await alarmStatus(thing), "scheduled", "the alarm is armed");
	await h.restart(context);
	await waited(() => alarmStatus(thing).then((status) => status === "fired"), "the alarm fired after the restart");
	assert.equal(h.errors.length, 0, "no task faulted after the restart");
	console.log("SCHEDULER EVIDENCE restart: thing", thing, "fired after worker restart");
});

it("fail closed: an alarm whose thing is removed before it is due sends nothing", async () => {
	h.respond([
		fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 4 })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Set.")]),
		fauxAssistantMessage([fauxText("Nothing came.")]),
	]);
	await h.ask("Wake me in four seconds.", context);
	const thing = thingOfLastResult();
	assert.ok(thing, "the schedule script answered the alarm's thing id");
	assert.equal((await alarmRows()).length, 1, "the alarm exists");
	// The server removes the alarm thing: the wake task must send nothing.
	await t.host.root(async (ctx) => {
		const place = await ctx.get(Workspace, { workspace: h.workspace });
		await place.removeThing!({ thing: thing as ThingId }, ctx);
	}, context);
	assert.equal((await alarmRows()).length, 0, "the alarm is gone");
	const runs = h.results().length;
	await sleep(6000);
	assert.equal(h.results().length, runs, "no run started after the removal");
	assert.equal(await alarmStatus(thing), undefined, "the removed alarm reads as nothing");
	assert.equal(h.errors.length, 0, "no task faulted");
});

it("list answers this session's alarms with their status", async () => {
	h.respond([
		fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 30 })], { stopReason: "toolUse" }),
		fauxAssistantMessage([codeCall(LIST, {}), fauxText("Listed.")], { stopReason: "toolUse" }),
	]);
	await h.ask("Set an alarm and list them.", context);
	const listed = (JSON.parse(listText()) as { alarms: { thing: string; text: string; status: string; dueAt: number }[] }).alarms;
	assert.equal(listed.length, 1, "one alarm listed");
	assert.equal(listed[0]!.status, "scheduled", "the listed alarm is scheduled");
	assert.match(listed[0]!.text, /SCHED ping/, "the listed alarm carries its text");
});

it("authorization: a viewer reads the alarm but cannot cancel it; an outsider cannot read it", async () => {
	h.respond([
		fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 30 })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Set.")]),
	]);
	await h.ask("Wake me in thirty seconds.", context);
	const thing = thingOfLastResult();
	assert.ok(thing, "the schedule script answered the alarm's thing id");
	const guest = await person(t, { name: "Guest", in: [h.workspace], role: "viewer" }, context);
	const guestClient = await t.client(guest, context);
	await guestClient.root(async (ctx) => {
		const ref = await ctx.get(AlarmKind.contract, { workspace: h.workspace, thing: thing as ThingId });
		assert.ok(withTicks(ref, "read"), "a viewer can read the alarm");
		assert.equal(withTicks(ref, "cancel"), undefined, "a viewer cannot cancel the alarm");
	}, context);
	const outsider = await person(t, { name: "Outsider" }, context);
	const outsiderClient = await t.client(outsider, context);
	const outsiderReads = await outsiderClient.root(async (ctx) => {
		try {
			const ref = await ctx.get(AlarmKind.contract, { workspace: h.workspace, thing: thing as ThingId });
			return withTicks(ref, "read") !== undefined;
		} catch {
			return false;
		}
	}, context);
	assert.equal(outsiderReads, false, "a person with no role in the session cannot read the alarm");
	assert.equal(await alarmStatus(thing), "scheduled", "the alarm stays scheduled");
});

it("fail closed: a lost grant at the due time sends nothing", async () => {
	let requestsAfterSet = 0;
	let set = false;
	const router = async (ctx: ModelContext) => {
		const last = lastUser(ctx);
		if (last.includes(ALARM)) {
			requestsAfterSet++;
			return fauxAssistantMessage([fauxText("SHOULD NOT WAKE")]);
		}
		if (last.includes("Wake me in three seconds.")) {
			if (!hasToolCallAfterLastUser(ctx))
				return fauxAssistantMessage([codeCall(SCHEDULE, { text: ALARM, inSeconds: 3 })], {
					stopReason: "toolUse",
				});
			set = true;
			return fauxAssistantMessage([fauxText("Set.")]);
		}
		if (set) requestsAfterSet++;
		throw new Error(`unrouted request: ${last.slice(0, 120)}`);
	};
	h.respond(Array.from({ length: 6 }, () => router as any));
	await h.ask("Wake me in three seconds.", context);
	const thing = thingOfLastResult();
	assert.ok(thing, "the schedule script answered the alarm's thing id");
	assert.equal(await alarmStatus(thing), "scheduled", "the alarm is armed");
	const store = await thingsStore(t.host, context);
	await store.setRole(
		{
			workspace: h.workspace,
			thing: thing as ThingId,
			party: { kind: "agent", session: h.session },
			role: "viewer",
			source: { kind: "manual" },
			by: { kind: "manual" },
		},
		context,
	);
	await sleep(5000);
	assert.equal(requestsAfterSet, 0, "no model request started after the lost grant");
	assert.equal(h.errors.length, 0, "no task faulted");
});

type ModelContext = { messages: readonly { role: string; content: unknown }[] };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("");
}

function lastUser(ctx: ModelContext): string {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "user") return textOf(m.content);
	}
	return "";
}

function hasToolCallAfterLastUser(ctx: ModelContext): boolean {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "user") return false;
		if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: any) => b?.type === "toolCall"))
			return true;
	}
	return false;
}

/** A `codemode` turn whose script calls one kind tool and answers its result. */
function codeCall(tool: string, args: Record<string, unknown>) {
	return fauxToolCall("codemode", {
		code: `return await tools.${tool}(${JSON.stringify(args)});`,
	});
}

/** The alarm's thing id the latest tool result answered. */
function thingOfLastResult(): string | undefined {
	const match = lastToolText().match(/"thing"\s*:\s*"([^"]+)"/);
	return match?.[1];
}

/** The latest tool result's text, as the model received it. */
function lastToolText(): string {
	return h.results().at(-1)?.text ?? "";
}

/** The latest list result's alarms JSON (a script's answer is the JSON after its Output line). */
function listText(): string {
	const listed = h
		.results()
		.map((row) => row.text)
		.find((text) => text.includes("alarms"));
	const at = listed?.indexOf("{") ?? -1;
	return at >= 0 ? listed!.slice(at) : "[]";
}

/** An alarm thing's status, read as the server. */
async function alarmStatus(thing: string): Promise<string | undefined> {
	try {
		return await statusOf(thing);
	} catch {
		// A removed or hidden thing reads as nothing (its wake-up must send nothing too).
		return undefined;
	}
}

async function statusOf(thing: string): Promise<string | undefined> {
	return asServer(async (ctx) => {
		const read = withTicks(
			await ctx.get(AlarmKind.contract, { workspace: h.workspace, thing: thing as ThingId }),
			"read",
		);
		return read?.status.value;
	});
}

/** The harness session's alarms, as the server sees them. */
async function alarmRows() {
	return asServer(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: h.workspace, kind: AlarmKind.name, from: "" });
		const view = await until(list.list, (now) => Array.isArray(now?.rows), within("the alarms", ctx));
		return view.rows;
	});
}

/** Polls until `done` passes (a bounded wait: what a case that fails names). */
async function waited(done: () => Promise<boolean>, what: string): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await done()) return;
		if (Date.now() - start > 30_000) throw new Error(`timed out: ${what}`);
		await sleep(250);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}
