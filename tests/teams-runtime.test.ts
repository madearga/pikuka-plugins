// Runtime tests of the Team Orchestrator plugin (`plugins/teams`) on the installed Pi Roam with the official test
// harness and a scripted faux model. No network, no paid model, no live Pi Roam data. Run: tests/run.sh.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
	TEST_MODEL_PROVIDER,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const SUBAGENTS = builtInPlugin("subagents");
const ENVIRONMENTS = builtInPlugin("environments");
const TOOLS = builtInPlugin("tools");
const ROOT = resolve("plugins/teams");

type Step = (ctx: { messages: readonly { role: string; content: unknown }[] }, model: { id: string }) => unknown;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("");
}

function lastUser(ctx: { messages: readonly { role: string; content: unknown }[] }): string {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "user") return textOf(m.content);
	}
	return "";
}

function hasAssistantToolCallAfterLastUser(ctx: { messages: readonly { role: string; content: unknown }[] }): boolean {
	for (let i = ctx.messages.length - 1; i >= 0; i--) {
		const m = ctx.messages[i]!;
		if (m.role === "user") return false;
		if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: any) => b?.type === "toolCall"))
			return true;
	}
	return false;
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	return Promise.race([
		p,
		new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms)),
	]);
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

function abortable(signal: AbortSignal | undefined, work: Promise<void>): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		const onAbort = () => resolve(true);
		signal?.addEventListener("abort", onAbort, { once: true });
		void work.then(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(false);
		});
	});
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

let t: TestServer;
let harnesses: TestHarness[] = [];
let savedConfig: string | undefined;
let savedAllow: string | undefined;

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	harnesses = [];
	savedConfig = process.env.PIKUKA_TEAMS_CONFIG;
	savedAllow = process.env.PIKUKA_TEAMS_MODEL_ALLOWLIST;
	delete process.env.PIKUKA_TEAMS_CONFIG;
	delete process.env.PIKUKA_TEAMS_MODEL_ALLOWLIST;
});
afterEach(async () => {
	if (savedConfig === undefined) delete process.env.PIKUKA_TEAMS_CONFIG;
	else process.env.PIKUKA_TEAMS_CONFIG = savedConfig;
	if (savedAllow === undefined) delete process.env.PIKUKA_TEAMS_MODEL_ALLOWLIST;
	else process.env.PIKUKA_TEAMS_MODEL_ALLOWLIST = savedAllow;
	for (const h of harnesses) await h?.close(context).catch(() => {});
	await t?.close(context);
});

async function providerId(workspace: TestHarness["workspace"]): Promise<string> {
	const rows = await (await thingsStore(t.host, context)).placesIn(workspace, context);
	const faux = rows.find((r) => r.kind === "pi.test-model-provider.faux");
	assert.ok(faux, "the test model provider thing exists in the harness workspace");
	return faux!.thing;
}

async function thisMachine(): Promise<string> {
	const machine = await t.host.root(
		async (ctx) => (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value,
		context,
	);
	assert.equal(typeof machine, "string");
	return machine as string;
}

it("team start: worker uses chosen model and thinking, lead is free, and the report wakes the idle lead", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const events: string[] = [];
	let workerModel: string | undefined;
	const workerGate = deferred();
	const workerStarted = deferred();
	const reportDelivered = deferred();

	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }, _o: unknown, _s: unknown, model: { id: string }) => {
		const last = lastUser(ctx);
		if (last.includes("TEAM-SUBTASK")) {
			workerModel = model.id;
			events.push(`worker-request model=${model.id}`);
			workerStarted.resolve();
			await workerGate.promise;
			events.push("worker-answer");
			return fauxAssistantMessage([fauxText("TEAM-RESULT-42")]);
		}
		if (last.includes("ARE-YOU-FREE")) {
			events.push("lead-answered-while-worker-busy");
			return fauxAssistantMessage([fauxText("Lead: yes, free.")]);
		}
		if (last.includes("TEAM-RESULT-42")) {
			events.push("lead-woken-by-worker-report");
			reportDelivered.resolve();
			return fauxAssistantMessage([fauxText("Lead: got the team report.")]);
		}
		if (last.includes("DELEGATE-TEAM")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				events.push("lead-starts-worker");
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const started = await tools.pikuka__teams__tools__team({ action: "start", name: "worker-1", ` +
								`task: "TEAM-SUBTASK: compute 6*7 and report.", provider: "${provider}", ` +
								`model: "faux-thinking", thinking: "high" });` +
								`const status = await tools.pikuka__teams__tools__team({ action: "status", name: "worker-1" });` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" });` +
								`return { started, status, listed };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			events.push("lead-turn-ended-after-start");
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 8 }, () => router as any));

	const submitted = await h.ask("DELEGATE-TEAM: hand 6*7 to a worker.", context);
	assert.equal(submitted.status, "done", "the lead turn settles without waiting for the worker");
	const result = h.results().find((r) => r.tool === "codemode");
	assert.ok(result && !result.isError, `codemode result: ${JSON.stringify(result)}`);
	assert.match(result!.text, /worker-1/);
	assert.match(result!.text, /"thinking":"high"/, "status/list shows the chosen thinking level");
	assert.match(result!.text, /"state":"working"/, "status reports the worker is working");
	assert.match(result!.text, /"started":true/);
	await within(workerStarted.promise, 15_000, "worker started");
	assert.equal(workerModel, "faux-thinking", "worker model is the chosen one");
	assert.ok(!events.includes("worker-answer"), "worker is held by its gate");

	const second = await h.ask("ARE-YOU-FREE?", context);
	assert.equal(second.status, "done");
	assert.ok(events.includes("lead-answered-while-worker-busy"), events.join(" | "));

	workerGate.resolve();
	await within(reportDelivered.promise, 20_000, "lead woken by worker report");
	await new Promise((r) => setTimeout(r, 300));
	assert.ok(events.includes("lead-woken-by-worker-report"));
	assert.ok(events.indexOf("lead-answered-while-worker-busy") < events.indexOf("worker-answer"));
	assert.ok(events.indexOf("worker-answer") < events.indexOf("lead-woken-by-worker-report"));
	console.log("TEAMS EVIDENCE model/thinking/wake:", events.join(" -> "));
});

it("team policy: a model outside the allowlist is refused and no worker starts", async () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "teams-cfg-"));
	const cfgPath = join(dir, "pikuka.teams.json");
	writeFileSync(cfgPath, JSON.stringify({ models: ["other-provider/faux"], stallSeconds: 60 }));
	process.env.PIKUKA_TEAMS_CONFIG = cfgPath;
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }) => {
		const last = lastUser(ctx);
		if (last.includes("ALLOWLIST-TEST")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`let outcome; try { await tools.pikuka__teams__tools__team({ action: "start", name: "blocked", ` +
								`task: "x", provider: "${provider}", model: "faux-thinking" }); outcome = "ALLOWED"; } ` +
								`catch (e) { outcome = "REFUSED:" + e.message; } ` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" }); ` +
								`return outcome + "|agents=" + listed.agents.length;`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: done.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 120)}`);
	};
	h.respond(Array.from({ length: 4 }, () => router as any));
	await h.ask("ALLOWLIST-TEST", context);
	const result = h.results().find((r) => r.tool === "codemode");
	assert.ok(result && !result.isError, JSON.stringify(result));
	assert.match(result!.text, /REFUSED:/);
	assert.match(result!.text, /not allowed by the allowlist/);
	assert.match(result!.text, /agents=0/, "no worker was started");
	rmSync(dir, { recursive: true, force: true });
});

it("team worktree: two parallel workers edit the same file in separate worktrees; dirty release refuses; clean release removes only its worktree", async () => {
	const repo = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "teams-repo-"));
	git(repo, ["init", "-q"]);
	writeFileSync(join(repo, "shared.txt"), "base\n");
	git(repo, ["add", "shared.txt"]);
	git(repo, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init"]);
	const machine = await thisMachine();
	const h = await testHarness(
		t,
		{ plugins: [ROOT, SUBAGENTS, ENVIRONMENTS, TOOLS], settings: "agent thing", location: { machine, folder: repo } },
		context,
	);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const gate = deferred();
	const aEdited = deferred();
	const bEdited = deferred();
	const aReport = deferred();
	const bReport = deferred();
	const events: string[] = [];
	let startResultText = "";

	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }) => {
		const last = lastUser(ctx);
		if (last.includes("WT-WORKER-A")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				events.push("A-write-request");
				return fauxAssistantMessage(
					[fauxToolCall("write", { path: "shared.txt", content: "from A\n" })],
					{ stopReason: "toolUse" },
				);
			}
			aEdited.resolve();
			events.push("A-edited");
			await gate.promise;
			events.push("A-answer");
			return fauxAssistantMessage([fauxText("WT-A-DONE")]);
		}
		if (last.includes("WT-WORKER-B")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				events.push("B-write-request");
				return fauxAssistantMessage(
					[fauxToolCall("write", { path: "shared.txt", content: "from B\n" })],
					{ stopReason: "toolUse" },
				);
			}
			bEdited.resolve();
			events.push("B-edited");
			await gate.promise;
			events.push("B-answer");
			return fauxAssistantMessage([fauxText("WT-B-DONE")]);
		}
		if (last.includes("WT-A-DONE")) {
			events.push("lead-woken-A");
			aReport.resolve();
			return fauxAssistantMessage([fauxText("Lead: got A.")]);
		}
		if (last.includes("WT-B-DONE")) {
			events.push("lead-woken-B");
			bReport.resolve();
			return fauxAssistantMessage([fauxText("Lead: got B.")]);
		}
		if (last.includes("DELEGATE-WT")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				events.push("lead-starts-two");
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const model = { provider: "${provider}", model: "faux-thinking", thinking: "off" };` +
								`const [a, b] = await Promise.all([` +
								`tools.pikuka__teams__tools__team({ action: "start", name: "w-a", task: "WT-WORKER-A", ...model, worktree: true }),` +
								`tools.pikuka__teams__tools__team({ action: "start", name: "w-b", task: "WT-WORKER-B", ...model, worktree: true })]);` +
								`return { a, b };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: two started.")]);
		}
		if (last.includes("RELEASE-WT")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const clean = await tools.pikuka__teams__tools__team({ action: "release", name: "w-a", confirm: "w-a" });` +
								`const dirty = await tools.pikuka__teams__tools__team({ action: "release", name: "w-b", confirm: "w-b" });` +
								`return { clean, dirty };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: release checked.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 14 }, () => router as any));

	const submitted = await h.ask("DELEGATE-WT", context);
	assert.equal(submitted.status, "done");
	const startResult = h.results().find((r) => r.tool === "codemode");
	assert.ok(startResult && !startResult.isError, JSON.stringify(startResult));
	startResultText = startResult!.text;
	const paths = [...startResultText.matchAll(/"worktree":"([^"]+)"/g)].map((m) => m[1]!);
	assert.equal(paths.length, 2, `two worktree paths in ${startResultText}`);
	assert.notEqual(paths[0], paths[1], "the two workers have different worktrees");
	await within(Promise.all([aEdited.promise, bEdited.promise]), 25_000, "both workers edited");
	assert.equal(readFileSync(join(paths[0]!, "shared.txt"), "utf8"), "from A\n");
	assert.equal(readFileSync(join(paths[1]!, "shared.txt"), "utf8"), "from B\n");
	assert.equal(readFileSync(join(repo, "shared.txt"), "utf8"), "base\n", "main folder is unchanged");
	gate.resolve();
	await within(Promise.all([aReport.promise, bReport.promise]), 25_000, "both reports woke the lead");
	await new Promise((r) => setTimeout(r, 300));
	// Make the first worktree clean (put the tracked file back as the test's owner); the second keeps uncommitted work.
	const aPath = paths.find((p) => readFileSync(join(p, "shared.txt"), "utf8") === "from A\n")!;
	const bPath = paths.find((p) => p !== aPath)!;
	writeFileSync(join(aPath, "shared.txt"), "base\n");
	// Unknown data in the temp folder beside the worktree must survive release.
	const aParent = dirname(aPath);
	writeFileSync(join(aParent, "keep-me.txt"), "unknown\n");
	const released = await h.ask("RELEASE-WT", context);
	assert.equal(released.status, "done");
	const relResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(relResult && !relResult.isError, JSON.stringify(relResult));
	assert.match(relResult!.text, /"released":true/, `clean release result: ${relResult!.text}`);
	assert.match(relResult!.text, /"released":false/, `dirty release refused: ${relResult!.text}`);
	assert.match(relResult!.text, /uncommitted/);
	assert.equal(existsSync(aPath), false, "clean worktree was removed");
	assert.equal(existsSync(join(aParent, "keep-me.txt")), true, "unknown file beside the worktree was kept");
	assert.equal(existsSync(join(aParent, ".pikuka-teams-worker.json")), false, "own marker was removed");
	assert.equal(existsSync(bPath), true, "dirty worktree was kept");
	assert.equal(readFileSync(join(bPath, "shared.txt"), "utf8"), "from B\n");
	console.log("TEAMS EVIDENCE worktree:", events.join(" -> "), "\nstart:", startResultText.slice(0, 600));
});

it("team worktree fails closed when the conversation has no folder location", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }) => {
		const last = lastUser(ctx);
		if (last.includes("WT-NOWHERE")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`try { await tools.pikuka__teams__tools__team({ action: "start", name: "nope", task: "x", ` +
								`provider: "${provider}", model: "faux-thinking", worktree: true }); return "STARTED"; } ` +
								`catch (e) { return "REFUSED:" + e.message; }`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: done.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 120)}`);
	};
	h.respond(Array.from({ length: 4 }, () => router as any));
	await h.ask("WT-NOWHERE", context);
	const result = h.results().find((r) => r.tool === "codemode");
	assert.ok(result && !result.isError, JSON.stringify(result));
	assert.match(result!.text, /REFUSED:/);
	assert.match(result!.text, /worktree needs a folder location/);
});

it("team send/list/status: a follow-up keeps the chosen model, wakes the idle lead, and status/list report honestly", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	process.env.PIKUKA_TEAMS_MODEL_ALLOWLIST = `${provider}/faux-thinking`;
	const events: string[] = [];
	const workerStarted = deferred();
	const firstGate = deferred();
	const firstReport = deferred();
	const followupSeen = deferred();
	const secondReport = deferred();
	let workerRequests = 0;

	const router = async (
		ctx: { messages: readonly { role: string; content: unknown }[] },
		_o: unknown,
		_s: unknown,
		model: { id: string },
	) => {
		const last = lastUser(ctx);
		if (last.includes("FIRST-TASK")) {
			workerRequests++;
			events.push(`worker-request-1 model=${model.id}`);
			workerStarted.resolve();
			await firstGate.promise;
			events.push("worker-first-answer");
			return fauxAssistantMessage([fauxText("FIRST-RESULT")]);
		}
		if (last.includes("FOLLOWUP-TASK")) {
			workerRequests++;
			events.push(`worker-request-2 model=${model.id}`);
			followupSeen.resolve();
			return fauxAssistantMessage([fauxText("SECOND-RESULT")]);
		}
		if (last.includes("FIRST-RESULT")) {
			events.push("lead-woken-first");
			firstReport.resolve();
			return fauxAssistantMessage([fauxText("Lead: got first.")]);
		}
		if (last.includes("SECOND-RESULT")) {
			events.push("lead-woken-second");
			secondReport.resolve();
			return fauxAssistantMessage([fauxText("Lead: got second.")]);
		}
		if (last.includes("START-FOLLOW")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`return await tools.pikuka__teams__tools__team({ action: "start", name: "worker-1", ` +
								`task: "FIRST-TASK", provider: "${provider}", model: "faux-thinking", thinking: "high" });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: started.")]);
		}
		if (last.includes("CHECK-BUSY")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const status = await tools.pikuka__teams__tools__team({ action: "status", name: "worker-1" }); ` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" }); ` +
								`return { status, listed };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: checked busy.")]);
		}
		if (last.includes("SEND-FOLLOW")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`return await tools.pikuka__teams__tools__team({ action: "send", name: "worker-1", ` +
								`message: "FOLLOWUP-TASK: also check line 3." });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: follow-up sent.")]);
		}
		if (last.includes("CHECK-DONE")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const status = await tools.pikuka__teams__tools__team({ action: "status", name: "worker-1" }); ` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" }); ` +
								`return { status, listed };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: checked done.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 160)}`);
	};
	h.respond(Array.from({ length: 80 }, () => router as any));

	const started = await h.ask("START-FOLLOW", context);
	assert.equal(started.status, "done");
	await within(workerStarted.promise, 15_000, "worker started");

	const busy = await h.ask("CHECK-BUSY", context);
	assert.equal(busy.status, "done");
	const busyResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(busyResult && !busyResult.isError, JSON.stringify(busyResult));
	assert.match(busyResult!.text, /"state":"working"/);
	assert.match(busyResult!.text, /"stallWarning":false/);
	assert.match(busyResult!.text, /"observedSeconds":/);
	assert.match(busyResult!.text, /"name":"worker-1"/);
	assert.match(busyResult!.text, /"thinking":"high"/);
	assert.match(busyResult!.text, /"idle"|"working"/);

	firstGate.resolve();
	await within(firstReport.promise, 20_000, "first report woke the lead");
	await new Promise((r) => setTimeout(r, 300));

	const sent = await h.ask("SEND-FOLLOW", context);
	assert.equal(sent.status, "done");
	const sendResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(sendResult && !sendResult.isError, JSON.stringify(sendResult));
	assert.match(sendResult!.text, /"sent":true/);
	await within(followupSeen.promise, 20_000, "follow-up reached worker");
	assert.equal(workerRequests, 2);
	assert.match(events.join(" -> "), /worker-request-2 model=faux-thinking/);
	await within(secondReport.promise, 20_000, "follow-up answer woke the lead");
	await new Promise((r) => setTimeout(r, 300));

	const done = await h.ask("CHECK-DONE", context);
	assert.equal(done.status, "done");
	const doneResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(doneResult && !doneResult.isError, JSON.stringify(doneResult));
	assert.match(doneResult!.text, /"state":"idle"/);
	assert.match(doneResult!.text, /SECOND-RESULT/);
	assert.match(doneResult!.text, /"stallWarning":false/);
	assert.match(doneResult!.text, /"thinking":"high"/);
	console.log("TEAMS FOLLOW-UP EVIDENCE:", events.join(" -> "));
});

it("team stop and stall warning: stop halts an active worker; long working observation is a warning only", async () => {
	process.env.PIKUKA_TEAMS_STALL_SECONDS = "1";
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const events: string[] = [];
	const workerStarted = deferred();
	const workerGate = deferred();
	const router = async (
		ctx: { messages: readonly { role: string; content: unknown }[] },
		options?: { signal?: AbortSignal },
	) => {
		const last = lastUser(ctx);
		if (last.includes("HOLD-TASK")) {
			events.push("worker-hold-request");
			workerStarted.resolve();
			if (await abortable(options?.signal, workerGate.promise)) {
				events.push("worker-hold-request-aborted");
				return fauxAssistantMessage([fauxText("ABORTED")], {
					stopReason: "aborted",
					errorMessage: "Request was aborted",
				});
			}
			events.push("worker-answered-after-stop");
			return fauxAssistantMessage([fauxText("HOLD-RESULT")]);
		}
		if (last.includes("HOLD-RESULT")) {
			events.push("lead-woken-after-stop");
			return fauxAssistantMessage([fauxText("Lead: unexpected report.")]);
		}
		if (last.includes("START-HOLD")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`return await tools.pikuka__teams__tools__team({ action: "start", name: "slow", task: "HOLD-TASK", ` +
								`provider: "${provider}", model: "faux-thinking" });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: slow started.")]);
		}
		if (last.includes("SLOW-STATUS")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `return await tools.pikuka__teams__tools__team({ action: "status", name: "slow" });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: status checked.")]);
		}
		if (last.includes("DO-STOP")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const stopped = await tools.pikuka__teams__tools__team({ action: "stop", name: "slow" }); ` +
								`const after = await tools.pikuka__teams__tools__team({ action: "status", name: "slow" }); ` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" }); ` +
								`return { stopped, after, listed };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: stopped.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 160)}`);
	};
	h.respond(Array.from({ length: 60 }, () => router as any));

	const started = await h.ask("START-HOLD", context);
	assert.equal(started.status, "done");
	await within(workerStarted.promise, 15_000, "worker started");
	await new Promise((r) => setTimeout(r, 1300));
	const stalled = await h.ask("SLOW-STATUS", context);
	assert.equal(stalled.status, "done");
	const stalledResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(stalledResult && !stalledResult.isError, JSON.stringify(stalledResult));
	assert.match(stalledResult!.text, /"state":"working"/);
	assert.match(stalledResult!.text, /"stallWarning":true/);
	assert.match(stalledResult!.text, /"stallSeconds":1/);
	assert.match(stalledResult!.text, /not proof that the worker is stuck/);

	const stopped = await within(h.ask("DO-STOP", context), 20_000, "stop call settles");
	assert.equal(stopped.status, "done");
	const stopResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(stopResult && !stopResult.isError, JSON.stringify(stopResult));
	assert.match(stopResult!.text, /"stopped":true/);
	assert.match(stopResult!.text, /"state":"stopped"/);

	workerGate.resolve();
	await new Promise((r) => setTimeout(r, 500));
	assert.ok(!events.includes("lead-woken-after-stop"), events.join(" -> "));
	assert.ok(!events.includes("worker-answered-after-stop"), events.join(" -> "));
	assert.ok(events.includes("worker-hold-request-aborted"), events.join(" -> "));
	console.log("TEAMS STOP EVIDENCE:", events.join(" -> "));
});

it("team accept/release: unmerged commits are protected; accept records a branch as evidence and release keeps it", async () => {
	const repo = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "teams-accept-"));
	git(repo, ["init", "-q"]);
	writeFileSync(join(repo, "base.txt"), "base\n");
	git(repo, ["add", "base.txt"]);
	git(repo, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "init"]);
	const initial = git(repo, ["rev-parse", "HEAD"]).trim();
	const current = git(repo, ["branch", "--show-current"]).trim();
	const machine = await thisMachine();
	const h = await testHarness(
		t,
		{ plugins: [ROOT, SUBAGENTS, ENVIRONMENTS, TOOLS], settings: "agent thing", location: { machine, folder: repo } },
		context,
	);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const reportDelivered = deferred();
	let worktreePath = "";

	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }) => {
		const last = lastUser(ctx);
		if (last.includes("WT-COMMIT-TASK")) {
			return fauxAssistantMessage([fauxText("WT-COMMIT-DONE")]);
		}
		if (last.includes("WT-COMMIT-DONE")) {
			reportDelivered.resolve();
			return fauxAssistantMessage([fauxText("Lead: got commit result.")]);
		}
		if (last.includes("START-COMMIT")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`return await tools.pikuka__teams__tools__team({ action: "start", name: "w-commit", ` +
								`task: "WT-COMMIT-TASK", provider: "${provider}", model: "faux-thinking", worktree: true });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: commit worker started.")]);
		}
		if (last.includes("RELEASE-BEFORE")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `return await tools.pikuka__teams__tools__team({ action: "release", name: "w-commit", confirm: "w-commit" });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: release checked.")]);
		}
		if (last.includes("ACCEPT-COMMIT")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `return await tools.pikuka__teams__tools__team({ action: "accept", name: "w-commit" });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: accepted evidence.")]);
		}
		if (last.includes("RELEASE-AFTER")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `return await tools.pikuka__teams__tools__team({ action: "release", name: "w-commit", confirm: "w-commit" });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: released.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 160)}`);
	};
	h.respond(Array.from({ length: 60 }, () => router as any));

	const submitted = await h.ask("START-COMMIT", context);
	assert.equal(submitted.status, "done");
	const startResult = h.results().find((r) => r.tool === "codemode");
	assert.ok(startResult && !startResult.isError, JSON.stringify(startResult));
	const match = startResult!.text.match(/"worktree":"([^"]+)"/);
	assert.ok(match, startResult!.text);
	worktreePath = match[1]!;
	await within(reportDelivered.promise, 20_000, "commit worker report woke lead");
	await new Promise((r) => setTimeout(r, 300));

	writeFileSync(join(worktreePath, "worker.txt"), "result\n");
	git(worktreePath, ["add", "worker.txt"]);
	git(worktreePath, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "worker work"]);
	const workerHead = git(worktreePath, ["rev-parse", "HEAD"]).trim();
	assert.notEqual(workerHead, initial, "worker committed ahead of base");
	assert.equal(git(worktreePath, ["status", "--porcelain"]).trim(), "", "worktree is clean with an unmerged commit");

	const before = await h.ask("RELEASE-BEFORE", context);
	assert.equal(before.status, "done");
	const beforeResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(beforeResult && !beforeResult.isError, JSON.stringify(beforeResult));
	assert.match(beforeResult!.text, /"released":false/);
	assert.match(beforeResult!.text, /"kept":true/);
	assert.match(beforeResult!.text, /no branch or tag preserves/);
	assert.equal(existsSync(worktreePath), true, "commit worktree was kept");

	const accepted = await h.ask("ACCEPT-COMMIT", context);
	assert.equal(accepted.status, "done");
	const acceptResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(acceptResult && !acceptResult.isError, JSON.stringify(acceptResult));
	assert.match(acceptResult!.text, /"accepted":true/);
	assert.match(acceptResult!.text, /"commits":\["[0-9a-f]{40}\\tworker work"\]/);
	assert.match(acceptResult!.text, /not human approval/);
	const branchMatch = acceptResult!.text.match(/"branch":"(pikuka\/w-commit-[0-9a-f]+)"/);
	assert.ok(branchMatch, acceptResult!.text);
	const branch = branchMatch[1]!;
	assert.equal(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim(), workerHead);
	assert.equal(git(repo, ["rev-parse", "HEAD"]).trim(), initial, "main branch was not changed");
	assert.equal(git(repo, ["branch", "--show-current"]).trim(), current, "checked-out branch was not changed");
	assert.equal(existsSync(join(repo, "worker.txt")), false, "accepted work was not auto-merged into main");
	assert.equal(existsSync(join(worktreePath, "worker.txt")), true, "worktree was kept after accept");

	const after = await h.ask("RELEASE-AFTER", context);
	assert.equal(after.status, "done");
	const afterResult = h.results().filter((r) => r.tool === "codemode").at(-1);
	assert.ok(afterResult && !afterResult.isError, JSON.stringify(afterResult));
	assert.match(afterResult!.text, /"released":true/);
	assert.equal(existsSync(worktreePath), false, "clean worktree removed after its commit was preserved on a branch");
	assert.equal(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim(), workerHead, "preserved branch still points at worker commit");
	assert.equal(git(repo, ["rev-parse", "HEAD"]).trim(), initial);
});

it("team rejects unsafe worker names before creating anything", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }) => {
		const last = lastUser(ctx);
		if (last.includes("BAD-NAME")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`let outcome; try { await tools.pikuka__teams__tools__team({ action: "start", name: "../escape", ` +
								`task: "x", provider: "${provider}", model: "faux-thinking" }); outcome = "ALLOWED"; } ` +
								`catch (e) { outcome = "REFUSED:" + e.message; } ` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" }); ` +
								`return outcome + "|agents=" + listed.agents.length;`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: done.")]);
		}
		throw new Error(`unrouted: ${last.slice(0, 120)}`);
	};
	h.respond(Array.from({ length: 4 }, () => router as any));
	await h.ask("BAD-NAME", context);
	const result = h.results().find((r) => r.tool === "codemode");
	assert.ok(result && !result.isError, JSON.stringify(result));
	assert.match(result!.text, /REFUSED:/);
	assert.match(result!.text, /worker name must start with a letter or digit/);
	assert.match(result!.text, /agents=0/);
});
