// End-to-end approval tests on real session workers (the production delivery path, not the in-process test harness):
// a proposal waits in the owner's Inbox; only the owner's yes makes the lesson and lets the parked call finish; a
// decline writes nothing and lets the parked call refuse. No network, no paid model, no live Pi Roam data.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	type FolderPath,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { LessonKind } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TOOL = "pikuka__memory__lesson__remember";
const LESSON = "Always check the service status before restarting it.";
const DECLINED = "Never store secrets in a repository.";

let t: TestServer;
let folder: FolderPath;
let owner: PagePerson;
let home: string;

beforeEach(async () => {
	folder = ids.folder(await mkdtemp(join(tmpdir(), "pikuka-memory-e2e-")));
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
	home = await asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const { workspace } = await makeWorkspace(
			things,
			Project,
			{ workspace: pi, name: "Home", input: { folder }, by: { kind: "person", person: owner.person } as const },
			ctx,
		);
		return workspace;
	});
});

afterEach(async () => {
	await t?.close(context);
	await rm(folder, { recursive: true, force: true });
});

it("approves a proposal through a real worker and creates the lesson", async () => {
	const session = await sessionWithScript([callAnswer(TOOL, { text: LESSON }), "Done."]);
	await send(session);
	const request = await asked();
	assert.equal((await lessonRows(session)).length, 0, "nothing exists while the proposal waits");
	await answer(request);
	await answerIn(session);
	await waited(async () => (await lessonRows(session)).length === 1, "the approved lesson");
	assert.equal((await lessonRows(session)).length, 1, "the yes made the lesson");
});

it("declines a proposal through a real worker and writes nothing", async () => {
	const session = await sessionWithScript([callAnswer(TOOL, { text: DECLINED }), "Done."]);
	await send(session);
	const request = await asked();
	await asOwner(async (ctx) => ctx.get(Request, { request }).then((the) => the.decline!({}, ctx)));
	await answerIn(session);
	assert.equal((await lessonRows(session)).length, 0, "a no makes no lesson");
});

/** A session in Home whose model calls the remember tool with `text`, then answers "Done.". */
async function sessionWithScript(script: unknown[]): Promise<SessionId> {
	const provider = await testModelProvider(t, { workspace: home as any, by: owner, script: script as any }, context);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
	return asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{ workspace: home as any, name: "Errands", input: { model }, by: { kind: "person", person: owner.person } as const },
			ctx,
		);
		return sessionOf(made.workspace);
	});
}

/** Sends the owner's input to `session`. */
async function send(session: SessionId): Promise<void> {
	await asOwner(async (ctx) => {
		const feed = await mainOf(session, ctx);
		await withTicks(feed, "send")!.submit({ parts: ["Go."], whenBusy: "steer", requestId: uuidv7() }, ctx);
	});
}

/** Waits for the agent's final answer in `session`'s main conversation. */
async function answerIn(session: SessionId): Promise<void> {
	await asOwner(async (ctx) => {
		const read = withTicks(await mainOf(session, ctx), "read")!;
		await until(read.view, (view) => answered(view as ConversationView | null), within("the answer", ctx));
	});
}

async function mainOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
	const agentId = (await import("@earendil-works/pi-roam/v1")).idOf(AgentKind, row!)!;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: agentId });
	const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
	return ctx.get(AgentConversation, { session, conversation: main });
}

/** The proposal the owner is asked to answer: waits for it in their Inbox (30 s bound). */
function asked(): Promise<string> {
	return asOwner(async (ctx) => {
		const inbox = await ctx.get(RequestInbox, {});
		const watching = await inbox.revision.watch(ctx);
		try {
			for (;;) {
				const revision = inbox.revision.value;
				const [row] = (await inbox.actionablePage({ limit: 10 }, ctx)).rows;
				if (row !== undefined) return row.request;
				await Promise.race([
					until(inbox.revision, (now) => now !== revision, within("the memory proposal", ctx)),
					sleep(30_000).then(() => {
						throw new Error(`no memory proposal reached the Inbox: ${JSON.stringify(t.errors)}`);
					}),
				]);
			}
		} finally {
			await watching.stop();
		}
	});
}

function answer(request: string): Promise<unknown> {
	return asOwner(async (ctx) => (await ctx.get(Request, { request })).answer!({ answer: { approve: true } }, ctx));
}

function lessonRows(session: SessionId) {
	return asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: session, kind: LessonKind.name, from: "" });
		return (await until(list.list, (view) => Array.isArray(view?.rows), within("the lessons", ctx))).rows;
	});
}

async function waited(done: () => Promise<boolean>, what: string): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await done()) return;
		if (Date.now() - start > 30_000) throw new Error(`timed out: ${what}`);
		await sleep(250);
	}
}

function answered(view: ConversationView | null): boolean {
	return view?.entries.some((entry) => entry.kind === "pi.assistant" && textOf(entry) === "Done.") ?? false;
}

function textOf(entry: EntryRecord): string | undefined {
	const message = entry.model?.[0];
	if (message?.role !== "assistant") return undefined;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (async () => (await t.client(owner, context)).root(fn, context))();
}

function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}
