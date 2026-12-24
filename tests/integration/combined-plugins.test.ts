// Combined integration test: pikuka.teams, pikuka.memory and pikuka.scheduler loaded together in one Pi Roam
// instance, on one real server and one real session (real session workers, production request delivery).
// Part 1 starts a real `pi-roam server` process on an isolated --dir and checks plugin registration.
// Part 2 drives one real session on testServer with scripted faux models: memory approval gates a lesson, the
// approved lesson and a scheduled alarm survive a server restart, a scheduled wake-up fires exactly once, and a
// teams worker parks on a memory proposal while the lead stays responsive.
// Part 3 uses the official harness (in-process worker link) only to see the prompt sections: the lesson enters the
// prompt only after approval.
// No network, no paid model, no live Pi Roam data. Run: tests/integration/run.sh.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	idOf,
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
	person,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall, RequestSettled, type RequestSettledValue } from "@earendil-works/pi-roam/v1/worker";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { AlarmKind } from "../../plugins/scheduler/contract.ts";
import { LessonKind } from "../../plugins/memory/contract.ts";
import { memoryPlugin } from "../../plugins/memory/plugin.ts";
import { SECTION_KEY } from "../../plugins/memory/sections.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "../..");
const TEAMS = join(REPO, "plugins/teams");
const MEMORY = join(REPO, "plugins/memory");
const SCHEDULER = join(REPO, "plugins/scheduler");
const ROAM_BIN =
	process.env.PI_ROAM_BIN ??
	["pi-roam", join(process.env.HOME ?? "", ".local/share/pi/install/current/bin/pi-roam")].find((bin) =>
		bin.includes("/") ? existsSync(bin) : Boolean(which(bin)),
	) ?? "pi-roam";

function which(bin: string): string | undefined {
	try {
		return execFileSync("sh", ["-c", 'command -v "$1"', "sh", bin], { encoding: "utf8" }).trim() || undefined;
	} catch {
		return undefined;
	}
}

const REMEMBER = "pikuka__memory__lesson__remember";
const MAIN_LESSON = "Always check the service status before restarting it.";
const WORKER_LESSON = "Worker lesson that must be declined.";
const PING_ONCE = "PING-ONCE-INTEGRATION";
const PING_RESTART = "PING-AFTER-RESTART-INTEGRATION";
const ASKED = memoryPlugin.id("asked");

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function textOfEntry(entry: EntryRecord): string {
	const message = entry.model?.[0];
	if (message === undefined) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content.map((part: any) => (part?.type === "text" ? part.text : "")).join("");
}

/** All text an assistant entry carries (including a code mode tool call, which is not a text part). */
function assistantTexts(entries: readonly EntryRecord[]): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message?.role !== "assistant") continue;
		const text = textOfEntry(entry);
		if (text !== "") texts.push(text);
	}
	return texts;
}

function allEntryTexts(entries: readonly EntryRecord[]): string[] {
	return entries.map((entry) => textOfEntry(entry)).filter((t) => t !== "");
}

async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const s = createServer();
		s.once("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const address = s.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			s.close(() => resolvePort(port));
		});
	});
}

// ---------------------------------------------------------------------------
// Part 1: a real `pi-roam server` process, isolated --dir, all three plugins loaded.
// ---------------------------------------------------------------------------
it("real pi-roam server process loads all three plugins together and stops cleanly", async () => {
	const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pikuka-integ-server-"));
	const dir = join(root, "pi");
	const pluginsDir = join(dir, "plugins");
	const env = {
		...process.env,
		HOME: join(root, "home"),
		XDG_CONFIG_HOME: join(root, "home/.config"),
		XDG_DATA_HOME: join(root, "home/.local/share"),
		XDG_STATE_HOME: join(root, "home/.local/state"),
		XDG_CACHE_HOME: join(root, "home/.cache"),
		TMPDIR: join(root, "tmp"),
	};
	let child: ReturnType<typeof spawn> | undefined;
	try {
		for (const d of [
			join(root, "home"),
			join(root, "home/.config"),
			join(root, "home/.local/share"),
			join(root, "home/.local/state"),
			join(root, "home/.cache"),
			join(root, "tmp"),
		]) await mkdir(d, { recursive: true });
		for (const [name, source] of [
			["pikuka.teams", TEAMS],
			["pikuka.memory", MEMORY],
			["pikuka.scheduler", SCHEDULER],
		] as const) {
			await cp(source, join(pluginsDir, name), { recursive: true });
		}
		const port = await freePort();
		child = spawn(ROAM_BIN, ["server", "--dir", dir, "--port", String(port)], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout?.on("data", (chunk) => (out += chunk.toString()));
		child.stderr?.on("data", (chunk) => (err += chunk.toString()));
		const deadline = Date.now() + 90_000;
		while (!/port \d+/.test(out)) {
			if (child.exitCode !== null) throw new Error(`pi-roam server exited early (${child.exitCode}): ${err.slice(0, 500)}`);
			if (Date.now() > deadline) throw new Error("timed out waiting for pi-roam server to listen");
			await sleep(250);
		}
		const announced = Number(out.match(/port (\d+)/)?.[1]);
		assert.equal(announced, port, "the server listens on the loopback port we gave");
		// The first line contains a sign-in link; keep it out of logs and only check the message shape.
		assert.match(out.split("\n")[0]!, /Pi Roam on .*, port \d+\./);

		const listRaw = execFileSync(ROAM_BIN, ["plugin", "list", "--dir", dir, "--json"], { env, encoding: "utf8" });
		const parsed = JSON.parse(listRaw) as { name: string; state: string }[] | { plugins?: { name: string; state: string }[] };
		const listed = Array.isArray(parsed) ? parsed : (parsed.plugins ?? []);
		for (const name of ["pikuka.teams", "pikuka.memory", "pikuka.scheduler"]) {
			const row = listed.find((p) => p.name === name);
			assert.ok(row, `${name} is registered in the real server`);
			assert.equal(row!.state, "loaded", `${name} is loaded in the real server`);
		}
		assert.equal(err.trim(), "", `no server errors on stderr: ${err.slice(0, 400)}`);

		// Loopback HTTP answer (a redirect or page is enough: the server is serving).
		const res = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
		assert.ok(res.status > 0 && res.status < 600, `server answers on loopback (status ${res.status})`);

		execFileSync(ROAM_BIN, ["stop", "--dir", dir, "--wait", "10"], { env, encoding: "utf8" });
		const exited = await Promise.race([
			new Promise<boolean>((r) => child!.once("exit", () => r(true))),
			sleep(15000).then(() => false),
		]);
		assert.equal(exited, true, "the real server process stopped after pi-roam stop");
		console.log("INTEGRATION EVIDENCE real server: pikuka.teams, pikuka.memory, pikuka.scheduler loaded on port", port);
	} finally {
		if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
		await rm(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Part 2: real testServer (real server + forked session workers) and one session with all three plugins.
// ---------------------------------------------------------------------------
let t: TestServer;
let owner: PagePerson;
let home: string;

beforeEach(async () => {
	t = await testServer({ plugins: [TEAMS, MEMORY, SCHEDULER, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
	const folder = ids.folder(await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pikuka-integ-folder-")));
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
});

async function asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	const client = await t.client(owner, context);
	return client.root(fn, context);
}

async function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}

async function asPerson<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	const client = await t.client(who, context);
	return client.root(fn, context);
}

async function mainOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
	const agentId = idOf(AgentKind, row!)!;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: agentId });
	const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
	return ctx.get(AgentConversation, { session, conversation: main });
}

async function entries(session: SessionId): Promise<readonly EntryRecord[]> {
	return asOwner(async (ctx) => {
		const view = (await mainOf(session, ctx)).view;
		return (await until(view, (v) => v !== null, within("the conversation view", ctx)))!.entries;
	});
}

async function send(session: SessionId, text: string): Promise<void> {
	await asOwner(async (ctx) => {
		const feed = await mainOf(session, ctx);
		await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
	});
}

async function waitFor(done: () => Promise<boolean>, what: string, ms = 45_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await done()) return;
		if (Date.now() - start > ms) throw new Error(`timed out: ${what}`);
		await sleep(200);
	}
}

async function waitAssistantText(session: SessionId, text: string, ms = 45_000): Promise<void> {
	await waitFor(
		async () => assistantTexts(await entries(session)).includes(text),
		`assistant text "${text}"`,
		ms,
	);
}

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
					until(inbox.revision, (now) => now !== revision, within("the proposal", ctx)),
					sleep(30_000).then(() => {
						throw new Error(`no proposal reached the Inbox: ${JSON.stringify(t.errors)}`);
					}),
				]);
			}
		} finally {
			await watching.stop();
		}
	});
}

async function answerRequest(request: string, approve: boolean): Promise<void> {
	await asOwner(async (ctx) => {
		const req = await ctx.get(Request, { request });
		if (approve) await req.answer!({ answer: { approve: true } }, ctx);
		else await req.decline!({}, ctx);
	});
}

async function lessonRows(session: SessionId) {
	return asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: session, kind: LessonKind.name, from: "" });
		const view = await until(list.list, (now) => Array.isArray(now?.rows), within("the lessons", ctx));
		return view.rows;
	});
}

async function alarmRow(session: SessionId, text: string) {
	return asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: session, kind: AlarmKind.name, from: "" });
		const view = await until(list.list, (now) => Array.isArray(now?.rows), within("the alarms", ctx));
		for (const row of view.rows) {
			const ref = withTicks(
				await ctx.get(AlarmKind.contract, { workspace: session, thing: row.thing }),
				"read",
			);
			if (ref === undefined) continue;
			if (ref.text.value === text) return { thing: row.thing, status: ref.status.value };
		}
		return undefined;
	});
}

it("one real session with all three plugins: gated memory, one-shot alarm, responsive lead, worker report, server restart persistence", async () => {
	const workerProvider = await testModelProvider(
		t,
		{
			workspace: home,
			by: owner,
			name: "FauxWorker",
			script: [
				callAnswer(REMEMBER, { text: WORKER_LESSON }),
				"WORKER-RESULT: worker handled the decline and finished.",
			],
		},
		context,
	);
	const mainProvider = await testModelProvider(
		t,
		{
			workspace: home,
			by: owner,
			name: "FauxMain",
			script: [
				callAnswer(REMEMBER, { text: MAIN_LESSON }),
				"Lesson saved.",
				`\u0001call codemode ${JSON.stringify({
					code:
						`const names = Object.keys(tools).filter((k) => k.includes("pikuka__")).sort(); ` +
						`const r = await tools.pikuka__scheduler__alarm__schedule({ text: "${PING_ONCE}", inSeconds: 2 }); ` +
						`return { names, r };`,
				})}`,
				"Scheduled.",
				"Alarm rang.",
				`\u0001call codemode ${JSON.stringify({
					code: `return await tools.pikuka__teams__tools__team({ action: "start", name: "w1", task: "WORKER-TASK", provider: "${workerProvider}", model: "faux-thinking", thinking: "high" });`,
				})}`,
				"Worker started.",
				"Lead: free while worker busy.",
				"Lead: got worker report.",
				`\u0001call codemode ${JSON.stringify({
					code: `return await tools.pikuka__scheduler__alarm__schedule(${JSON.stringify({ text: PING_RESTART, inSeconds: 12 })});`,
				})}`,
				"Alarm set for restart.",
				"Alarm after restart.",
			],
		},
		context,
	);

	const session = await asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const model = { provider: mainProvider, model: ids.model("faux-1"), thinking: "off" } as const;
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{ workspace: home as any, name: "Combined", input: { model }, by: { kind: "person", person: owner.person } as const },
			ctx,
		);
		return sessionOf(made.workspace);
	});

	// --- 1. memory proposal waits for the owner's approval ---
	await send(session, "Remember the main lesson.");
	const mainRequest = await asked();
	assert.equal((await lessonRows(session)).length, 0, "no lesson exists while the proposal waits");
	await answerRequest(mainRequest, true);
	await waitFor(async () => (await lessonRows(session)).length === 1, "the approved main lesson");
	await waitAssistantText(session, "Lesson saved.");
	assert.equal((await lessonRows(session)).length, 1);

	// --- 2. scheduler short alarm fires exactly once, and all three plugins' tools were callable together ---
	await send(session, "Schedule the short alarm.");
	await waitAssistantText(session, "Scheduled.");
	const combinedToolNames = [
		"pikuka__teams__tools__team",
		"pikuka__memory__lesson__remember",
		"pikuka__memory__lesson__revise",
		"pikuka__memory__lesson__forget",
		"pikuka__scheduler__alarm__schedule",
		"pikuka__scheduler__alarm__list",
		"pikuka__scheduler__alarm__cancel",
	];
	const listedTools = allEntryTexts(await entries(session)).join("\n");
	for (const name of combinedToolNames) {
		assert.ok(listedTools.includes(`"${name}"`), `${name} is registered in the same session's code mode tools`);
	}
	assert.equal(
		combinedToolNames.filter((name) => listedTools.includes(`"${name}"`)).length,
		combinedToolNames.length,
		"all three plugins' tools are listed together with no conflict",
	);
	const alarm = await alarmRow(session, PING_ONCE);
	assert.ok(alarm, "the short alarm exists in the session");
	assert.equal(alarm!.status, "scheduled");
	await waitFor(
		async () => (await alarmRow(session, PING_ONCE))?.status === "fired",
		"the short alarm marked fired",
	);
	await waitAssistantText(session, "Alarm rang.");
	await sleep(2500);
	const onceEntries = (await entries(session)).filter((e) => textOfEntry(e).includes(PING_ONCE));
	assert.equal(onceEntries.length, 1, "the short wake-up message is in the conversation exactly once");
	assert.equal(t.errors.length, 0, `no server errors so far: ${JSON.stringify(t.errors)}`);

	// --- 3. teams worker with own model; lead stays free while worker is parked on memory ---
	await send(session, "Delegate to the worker.");
	await waitAssistantText(session, "Worker started.");
	const workerRequest = await asked();
	assert.notEqual(workerRequest, mainRequest, "the worker raised its own memory proposal");
	// Guest Viewer cannot approve a proposal in the combined instance.
	const guest = await person(t, { name: "Guest", in: [home as any], role: "viewer" }, context);
	await assert.rejects(
		asPerson(guest, async (ctx) => {
			const req = await ctx.get(Request, { request: workerRequest });
			return req.answer!({ answer: { approve: true } }, ctx);
		}),
		undefined,
		"a Viewer cannot approve the worker proposal",
	);
	assert.equal((await lessonRows(session)).length, 1, "the guest's refused answer wrote nothing");
	// The lead answers a normal message while the worker is still parked (not yet finished).
	await send(session, "Are you free?");
	await waitAssistantText(session, "Lead: free while worker busy.");
	const beforeDecline = assistantTexts(await entries(session));
	assert.ok(!beforeDecline.includes("Lead: got worker report."), "the worker has not reported yet");
	// Declining the worker proposal refuses its call; the worker then finishes and its report wakes the lead.
	await answerRequest(workerRequest, false);
	await waitAssistantText(session, "Lead: got worker report.", 60_000);
	assert.equal((await lessonRows(session)).length, 1, "the declined worker lesson was not written");
	const texts = assistantTexts(await entries(session));
	assert.ok(
		texts.indexOf("Lead: free while worker busy.") < texts.indexOf("Lead: got worker report."),
		"the lead answered before the worker report arrived",
	);
	assert.equal(t.errors.length, 0, `no server errors before restart: ${JSON.stringify(t.errors)}`);

	// --- 4. pending alarm and approved lesson survive a full server restart ---
	await send(session, "Schedule the restart alarm.");
	await waitAssistantText(session, "Alarm set for restart.");
	const pending = await alarmRow(session, PING_RESTART);
	assert.ok(pending, "the restart alarm exists before restart");
	assert.equal(pending!.status, "scheduled", "the restart alarm is pending before restart");
	t = await t.restart(context);
	// The lesson thing and the alarm row are still in the session workspace after restart.
	await waitFor(async () => (await lessonRows(session)).length === 1, "the approved lesson survives the server restart", 45_000);
	const afterRestart = await alarmRow(session, PING_RESTART);
	assert.ok(afterRestart, "the pending alarm survived the server restart");
	await waitFor(
		async () => (await alarmRow(session, PING_RESTART))?.status === "fired",
		"the restart alarm fired after the server restart",
		60_000,
	);
	await waitAssistantText(session, "Alarm after restart.", 60_000);
	await sleep(2500);
	const restartEntries = (await entries(session)).filter((e) => textOfEntry(e).includes(PING_RESTART));
	assert.equal(restartEntries.length, 1, "the restart wake-up message is in the conversation exactly once");
	assert.equal(t.errors.length, 0, `no server errors after restart: ${JSON.stringify(t.errors)}`);
	console.log("INTEGRATION EVIDENCE real session: main lesson approved; alarms fired once; worker parked on memory while lead answered; lesson and alarm survived server restart");
}, { timeout: 180_000 });

// ---------------------------------------------------------------------------
// Part 3: official harness (in-process worker link) — prompt section only after approval.
// ---------------------------------------------------------------------------
it("harness with all three plugins: the approved lesson enters the prompt only after approval", async () => {
	const harnesses: TestHarness[] = [];
	try {
		const h = await testHarness(
			t,
			{ plugins: [MEMORY, SCHEDULER, TEAMS], settings: "agent thing" },
			context,
		);
		harnesses.push(h);
		h.respond([
			fauxAssistantMessage([fauxToolCall(REMEMBER, { text: MAIN_LESSON })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Proposed.")]),
		]);
		const asking = h.ask("Remember the integrated lesson.", context);
		const rejection = asking.catch(() => {});
		const request = await asked();
		const before = h.sections().get(SECTION_KEY) ?? "";
		assert.doesNotMatch(before, /Always check the service status/, "the lesson is not in the prompt while pending");
		await answerRequest(request, true);
		await relaySettlement(h, request, { status: "resolved", result: { approve: true } });
		await rejection;
		h.respond([fauxAssistantMessage([fauxText("Still remembered.")])]);
		await h.ask("What do you remember now?", context);
		const after = h.sections().get(SECTION_KEY) ?? "";
		assert.match(after, /Always check the service status before restarting it/, "the approved lesson is in the prompt");
		assert.equal(h.errors.length, 0, "no harness errors");
		console.log("INTEGRATION EVIDENCE harness prompt: lesson absent before approval, present after approval");
	} finally {
		for (const h of harnesses) await h?.close(context).catch(() => {});
	}
});

/** Relays a RequestSettled value from the server's request answer to the in-process harness worker task. */
async function relaySettlement(h: TestHarness, request: string, value: RequestSettledValue): Promise<void> {
	const durable = (await h.harness(context)).durable;
	for (let attempt = 0; attempt < 400; attempt++) {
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
	throw new Error(`no live task waiting for request ${request}`);
}
