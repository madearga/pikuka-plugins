// Behavior tests of the pikuka.memory plugin on a test server and a test harness (the faux test model): a
// proposal waits and writes only on a person's yes, a decline writes nothing, only a person with Edit answers,
// a worker restart resumes a parked proposal, one session's lessons never reach another session's prompt, and
// revise and forget go through the same gate. No network, no paid model, no live Pi Roam data.
// Run: plugins/memory/test/run.sh
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { resolve } from "node:path";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
	ThingsList,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things, makeThing } from "@earendil-works/pi-roam/v1/server";
import { LessonKind } from "../contract.ts";
import { memoryPlugin } from "../plugin.ts";
import { SECTION_KEY } from "../sections.ts";
import {
	type PagePerson,
	person,
	owner as machineOwner,
	type SettledSubmissionRecord,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	TEST_MODEL_PROVIDER,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	RequestSettled,
	type RequestSettledValue,
} from "@earendil-works/pi-roam/v1/worker";

const ROOT = resolve("plugins/memory");
const TOOL = "pikuka__memory__lesson__remember";
const REVISE_TOOL = "pikuka__memory__lesson__revise";
const FORGET_TOOL = "pikuka__memory__lesson__forget";

/** The lesson the first tests propose. */
const LESSON = "Always check the service status before restarting it.";
/** The text a revise proposes. */
const REVISED = "Check the service status first, then restart it.";

let t: TestServer;
let h: TestHarness;
let owner: PagePerson;

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
});

afterEach(async () => {
	await h?.close(context);
	await t?.close(context);
});

it("writes a lesson only after an Editor approves, and lists it from then on", async () => {
	const pending = propose(LESSON);
	const request = await asked();
	assert.equal((await lessonRows()).length, 0, "nothing exists while the proposal waits");
	await approve(request);
	await pending;
	assert.equal((await lessonRows()).length, 1, "the yes made the lesson");
	assert.match(lastToolText(), /approved/, "the call answers the approval");
	await heldLesson();
	h.respond([textStep("Noted.")]);
	await h.ask("What do you remember here?", context);
	assert.match(section(), new RegExp(escape(LESSON)), "the approved lesson is in the prompt");
});

it("a declined proposal writes nothing", async () => {
	const pending = propose("Never store secrets in a repository.");
	const request = await asked();
	await decline(request);
	await pending;
	assert.equal((await lessonRows()).length, 0, "a no makes no lesson");
	assert.match(lastToolText(), /declined/, "the call refuses by the answer");
});

it("only a person with Edit answers a proposal", async () => {
	const guest = await person(t, { name: "Guest", in: [h.workspace], role: "viewer" }, context);
	const pending = propose("Guests cannot write memory here.");
	const request = await asked();
	await assert.rejects(
		as(guest, async (ctx) => {
			const theRequest = await ctx.get(Request, { request });
			return theRequest.answer!({ answer: { approve: true } }, ctx);
		}),
		undefined,
		"a Viewer answers no proposal",
	);
	assert.equal((await lessonRows()).length, 0, "a refused answer changes nothing");
	await approve(request);
	await pending;
	assert.equal((await lessonRows()).length, 1, "the Editor's answer still decides");
});

it("a parked proposal survives a worker restart", async () => {
	h.respond([callStep(TOOL, { text: LESSON }), textStep("Proposed.")]);
	const asking = h.ask("Remember this across a restart.", context);
	const rejection = asking.catch(() => {});
	const request = await asked();
	await h.restart(context);
	await rejection;
	await approve(request);
	await waited(
		() => lessonRows().then((rows) => rows.length === 1),
		"the lesson made after the restart",
	);
	await heldLesson();
	h.respond([textStep("Noted.")]);
	await h.ask("What do you remember?", context);
	assert.match(section(), new RegExp(escape(LESSON)));
});

it("an approved lesson survives a worker restart", async () => {
	const pending = propose(LESSON);
	await approve(await asked());
	await pending;
	await heldLesson();
	await h.restart(context);
	await heldLesson();
	h.respond([textStep("Still remembered.")]);
	await h.ask("What do you remember after the restart?", context);
	assert.match(section(), new RegExp(escape(LESSON)), "the lesson is in the prompt after a worker restart");
});

it("one session's lessons never reach another session's prompt", async () => {
	const everywhere = await asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const made = await makeThing(
			things,
			LessonKind,
			{
				workspace: pi,
				name: "Everywhere",
				input: { text: "Run export HOME before gh." },
				by: { kind: "person", person: owner.person } as const,
			},
			ctx,
		);
		return made.thing;
	});
	const pending = propose("This session's own lesson only.");
	const request = await asked();
	await approve(request);
	await pending;
	// The list holds this session's lesson and the everywhere lesson from Pi.
	const mine = (await lessonRows()).find((row) => row.thing !== everywhere)?.thing;
	assert.ok(mine, "the session's own lesson is in its list");
	await h.held(mine, () => true, context);
	const h2 = await testHarness(t, { plugins: [ROOT] }, context);
	await h2.held(everywhere, () => true, context);
	h.respond([textStep("A.")]);
	await h.ask("What do you remember?", context);
	assert.match(section(), /This session's own lesson only/);
	assert.match(section(), /export HOME/, "a lesson of Pi holds in every session");
	h2.respond([textStep("B.")]);
	await h2.ask("What do you remember?", context);
	const theirs = h2.sections().get(SECTION_KEY) ?? "";
	assert.match(theirs, /export HOME/, "the everywhere lesson is here too");
	assert.doesNotMatch(theirs, /This session's own lesson only/, "another session's lesson is not");
	let leaked = false;
	await Promise.race([
		h2.held(mine, () => {
			leaked = true;
			return true;
		}, context),
		sleep(4_000),
	]);
	assert.equal(leaked, false, "session B never holds session A's lesson");
	await h2.close(context);
});

it("revise and forget go through the same approval", async () => {
	const pending = propose(LESSON);
	const request = await asked();
	await approve(request);
	await pending;
	const lesson = (await lessonRows())[0]!.thing;
	await heldLesson();

	const revising = proposeOn(REVISE_TOOL, { lesson, text: REVISED });
	const reviseRequest = await asked();
	await approve(reviseRequest);
	await revising;
	assert.equal(await lessonText(lesson), REVISED, "the yes replaced the text");
	await heldLesson();
	h.respond([textStep("Revised.")]);
	await h.ask("What do you remember now?", context);
	assert.match(section(), new RegExp(escape(REVISED)));
	assert.doesNotMatch(section(), /Always check/, "the old text is gone");

	const forgetting = proposeOn(FORGET_TOOL, { lesson });
	const forgetRequest = await asked();
	await decline(forgetRequest);
	await forgetting;
	assert.equal(await lessonText(lesson), REVISED, "a declined forget changes nothing");
	const forgettingAgain = proposeOn(FORGET_TOOL, { lesson });
	const forgetRequestAgain = await asked();
	await approve(forgetRequestAgain);
	await forgettingAgain;
	assert.equal(await lessonText(lesson), "", "the yes emptied the text");
	h.respond([textStep("Forgotten.")]);
	await h.ask("Anything left?", context);
	assert.doesNotMatch(section(), new RegExp(escape(REVISED)), "the forgotten lesson left the prompt");
});


/** A respond step the harness takes: the model calls `tool` (the harness wants messages, not bare parts). */
function callStep(tool: string, args: Record<string, unknown>) {
	return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
}

/** A respond step the harness takes: the model answers with `text`. */
function textStep(text: string) {
	return fauxAssistantMessage([fauxText(text)]);
}

/** Sends an input whose model proposes with `tool`, and waits for the run to settle. */
function proposeOn(tool: string, args: Record<string, unknown>): Promise<SettledSubmissionRecord> {
	h.respond([callStep(tool, args), textStep("Proposed.")]);
	return h.ask("Remember something.", context);
}

function propose(text: string): Promise<SettledSubmissionRecord> {
	return proposeOn(TOOL, { text });
}

/** The proposal the owner is asked to answer: waits for it in their Inbox (20 s, then the host's errors). */
function asked(): Promise<string> {
	return asOwner(async (ctx) => {
		const inbox = await ctx.get(RequestInbox, {});
		const watching = await inbox.revision.watch(ctx);
		try {
			for (;;) {
				const revision = inbox.revision.value;
				const [row] = (await inbox.actionablePage({ limit: 10 }, ctx)).rows;
				if (row !== undefined) return row.request;
				const bound = sleep(20_000).then(() => {
					throw new Error(`no memory proposal reached the Inbox: ${JSON.stringify(h.errors)}`);
				});
				await Promise.race([until(inbox.revision, (now) => now !== revision, within("the memory proposal", ctx)), bound]);
			}
		} finally {
			await watching.stop();
		}
	});
}

async function approve(request: string): Promise<void> {
	await asOwner(async (ctx) => (await ctx.get(Request, { request })).answer!({ answer: { approve: true } }, ctx));
	await relaySettlement(request, { status: "resolved", result: { approve: true } });
}

async function decline(request: string): Promise<void> {
	await asOwner(async (ctx) => (await ctx.get(Request, { request })).decline!({}, ctx));
	await relaySettlement(request, { status: "declined" });
}

/** The ASKED memo key: identifies the parked call's task on the test harness's durable. */
const ASKED = memoryPlugin.id("asked");

/**
 * testHarness links its in-process worker as a child link; the server's delivery bridge sends the settlement to a
 * separate spawned worker instead (the production link). Relay the same RequestSettled value to the task here.
 */
async function relaySettlement(request: string, value: RequestSettledValue): Promise<void> {
	const durable = (await h.harness(context)).durable;
	const key = RequestSettled.key(request);
	for (let attempt = 0; attempt < 200; attempt++) {
		const { tasks } = await durable.inspect(context);
		const task = tasks.find(({ record }) => {
			const memo = (record.memos as Record<string, { request?: string }> | undefined)?.[ASKED];
			return memo?.request === request;
		});
		if (task !== undefined) {
			const result = await durable.signal(task.record.id, RequestSettled, request, value, context);
			assert.ok(result === "delivered" || result === "duplicate", `settlement relayed: ${result}`);
			return;
		}
		await sleep(25);
	}
	throw new Error(`no live task waiting for request ${request} (signal ${key.key})`);
}

/** The lessons of the harness's session, as the owner sees them. */
async function lessonRows() {
	return asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: h.workspace, kind: LessonKind.name, from: "" });
		const view = await until(list.list, (now) => Array.isArray(now?.rows), within("the lessons", ctx));
		return view.rows;
	});
}

/** Waits until the worker holds the session's one lesson. */
async function heldLesson(): Promise<void> {
	const rows = await lessonRows();
	await h.held(rows[0]!.thing, () => true, context);
}

/** A lesson's text, read by the owner. */
async function lessonText(lesson: string): Promise<string> {
	return asOwner(async (ctx) => {
		const read = withTicks(await ctx.get(LessonKind.contract, { workspace: h.workspace, thing: lesson }), "read")!;
		return read.text.value;
	});
}

/** The lessons section of the harness's latest request, as the model received it. */
function section(): string {
	return h.sections().get(SECTION_KEY) ?? "";
}

/** The last tool result of the latest request, as the model received it. */
function lastToolText(): string {
	return h.results().at(-1)?.text ?? "";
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

/** The regular-expression letters of a text, for `assert.match` with a lesson's words. */
function escape(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return hostRoot(t, owner, fn);
}

function as<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return hostRoot(t, who, fn);
}

async function hostRoot<T>(
	server: Pick<TestServer, "host">,
	who: PagePerson,
	fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	const client = await server.client(who, context);
	return client.root(fn, context);
}

function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}
