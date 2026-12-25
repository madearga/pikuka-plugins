// The Pikuka Monitor's data layer on the installed Pi Roam: the pure run→state mapping it shows
// (monitor-state.ts), and the session agent thing's own lists (`pi.sessions.agent`) over real Teams workers —
// the exact rows the monitor's pane holds. Official test harness, scripted faux model: no network, no paid
// model, no live Pi Roam data. Run: tests/run.sh.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until as untilValue } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { EpochMs } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, TEST_MODEL_PROVIDER, type TestHarness, type TestServer, testHarness, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { AgentKind, type ConversationInfo, type SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { resolve } from "node:path";
import { byWork, folderName, stateOf } from "./plugins/teams/monitor-state.ts";

const SUBAGENTS = builtInPlugin("subagents");
const ROOT = resolve("plugins/teams");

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

/** Polls `probe` until `ok` holds (the agent thing's lists settle on the server's own report tick). */
async function until<T>(what: string, ms: number, probe: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await probe();
		if (ok(v)) return v;
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 250));
	}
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

let t: TestServer;
let harnesses: TestHarness[] = [];

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	harnesses = [];
});
afterEach(async () => {
	for (const h of harnesses) await h?.close(context).catch(() => {});
	await t?.close(context);
});

async function providerId(workspace: TestHarness["workspace"]): Promise<string> {
	const rows = await (await thingsStore(t.host, context)).placesIn(workspace, context);
	const faux = rows.find((r) => r.kind === "pi.test-model-provider.faux");
	assert.ok(faux, "the test model provider thing exists in the harness workspace");
	return faux!.thing;
}

/** The session's served agent thing (`AgentKind.contract`, as the monitor's pane holds it): its lists. */
async function agentThingOf(session: TestHarness["session"]): Promise<{
	conversations: { rows: ConversationInfo[] };
	subagents: { rows: SubagentRow[] };
	main: string | null;
}> {
	const things = await thingsStore(t.host, context);
	const place = (await things.placesIn(session, context)).find((r) => r.kind === AgentKind.name);
	assert.ok(place, `the session has an agent thing of kind ${AgentKind.name}`);
	const thing = place!.thing;
	return t.host.root(async (ctx) => {
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
		try {
			const conversations = await untilValue(agent.conversations, (v) => v !== undefined, ctx);
			const subagents = await untilValue(agent.subagents, (v) => v !== undefined, ctx);
			const main = await untilValue(agent.main, (v) => v !== undefined, ctx);
			return {
				conversations: { rows: conversations?.rows ?? [] },
				subagents: { rows: subagents?.rows ?? [] },
				main: main ?? null,
			} as any;
		} finally {
			agent.release();
		}
	}, context) as Promise<any>;
}

function rowOf(agents: Awaited<ReturnType<typeof agentThingOf>>, name: string): SubagentRow | undefined {
	return agents.subagents.rows.find((r) => r.name === name);
}

it("monitor state: a run's kinds map to the pane's states (working, starting, finished, failed, stopped)", () => {
	const at = 1_000 as EpochMs;
	const key = "c1" as ConversationKey;
	const base = { conversation: key, name: "w", model: null, location: null, lastActivityAt: at };
	const busy = { ...base, run: { kind: "busy", work: { startedAt: at, rounds: 2, step: { kind: "tools", names: ["read"] } } } } as unknown as ConversationInfo;
	assert.equal(stateOf(busy), "working");
	const starting = { ...base, run: { kind: "idle" }, lastActivityAt: 0 as EpochMs } as unknown as ConversationInfo;
	assert.equal(stateOf(starting), "starting", "idle with no activity is a worker that has not reported yet");
	const finished = { ...base, run: { kind: "idle" } } as unknown as ConversationInfo;
	assert.equal(stateOf(finished), "finished", "idle with activity: the run ended, success is not claimed");
	const failed = { ...base, run: { kind: "failed", reason: "overhead" } } as unknown as ConversationInfo;
	assert.equal(stateOf(failed), "failed");
	const stopped = { ...base, run: { kind: "stopped", reason: "aborted" } } as unknown as ConversationInfo;
	assert.equal(stateOf(stopped), "stopped");
});

it("monitor order: working workers first, then the newest activity first", () => {
	const at = (ms: number) => ms as EpochMs;
	const idleOld = { conversation: "a" as ConversationKey, name: "old", model: null, location: null, run: { kind: "idle" }, lastActivityAt: at(1), forked: false } as unknown as SubagentRow;
	const idleNew = { ...idleOld, conversation: "b" as ConversationKey, name: "new", lastActivityAt: at(2) } as unknown as SubagentRow;
	const working = { ...idleOld, conversation: "c" as ConversationKey, name: "busy", run: { kind: "busy", work: { startedAt: at(1), rounds: 0, step: { kind: "thinking" } } }, lastActivityAt: at(1) } as unknown as SubagentRow;
	const ordered = byWork([idleOld, idleNew, working]).map((r) => r.name);
	assert.deepEqual(ordered, ["busy", "new", "old"]);
});

it("folderName: a location's last segment on either separator", () => {
	assert.equal(folderName("/tmp/pikuka-teams-x/w-a"), "w-a");
	assert.equal(folderName("C:\\tmp\\pikuka-teams-x\\w-a"), "w-a");
});

it("monitor data: the agent thing lists the workers the team tool started (the pane's rows), and the runs the tool reports map through stateOf", async () => {
	// The harness's fixture stands in for the sessions worker facet, so the agent thing's rows carry no run
	// reports here (registry rows only, "starting" while nothing landed): the live states are asserted by the
	// real-Chromium test in the lab. Here: the lists the pane reads, and the RunState the tool reports.
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const events: string[] = [];
	const oneGate = deferred();
	const oneStarted = deferred();

	const router = async (ctx: { messages: readonly { role: string; content: unknown }[] }, options?: { signal?: AbortSignal }, _s?: unknown, model?: { id: string }) => {
		const last = lastUser(ctx);
		if (last.includes("WORKER-ONE-TASK")) {
			events.push(`worker-one model=${model?.id ?? "?"}`);
			oneStarted.resolve();
			if (await abortable((options as { signal?: AbortSignal } | undefined)?.signal, oneGate.promise)) {
				events.push("worker-one-aborted");
				return fauxAssistantMessage([fauxText("ONE-ABORTED")], {
					stopReason: "aborted",
					errorMessage: "Request was aborted",
				});
			}
			events.push("worker-one-answer");
			return fauxAssistantMessage([fauxText("ONE-RESULT-42")]);
		}
		if (last.includes("WORKER-TWO-TASK")) {
			events.push("worker-two-answer");
			return fauxAssistantMessage([fauxText("TWO-RESULT-7")]);
		}
		if (last.includes("TWO-RESULT-7")) {
			events.push("lead-got-two");
			return fauxAssistantMessage([fauxText("Lead: got two.")]);
		}
		if (last.includes("ONE-RESULT-42")) {
			events.push("lead-got-one");
			return fauxAssistantMessage([fauxText("Lead: got one.")]);
		}
		if (last.includes("ARE-YOU-FREE")) {
			events.push("lead-free-while-one-busy");
			return fauxAssistantMessage([fauxText("Lead: free.")]);
		}
		if (last.includes("START-TWO-WORKERS")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				events.push("lead-starts-two");
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const both = await Promise.all([` +
								`tools.pikuka__teams__tools__team({ action: "start", name: "w-one", task: "WORKER-ONE-TASK: compute 6*7.", provider: "${provider}", model: "faux-thinking", thinking: "high" }),` +
								`tools.pikuka__teams__tools__team({ action: "start", name: "w-two", task: "WORKER-TWO-TASK: compute 3+4.", provider: "${provider}", model: "faux-thinking" })]);` +
								`return both;`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: two workers started.")]);
		}
		if (last.includes("CHECK-WORKERS")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const one = await tools.pikuka__teams__tools__team({ action: "status", name: "w-one" });` +
								`const two = await tools.pikuka__teams__tools__team({ action: "status", name: "w-two" });` +
								`return { one, two };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: checked.")]);
		}
		if (last.includes("STOP-WORKER-ONE")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const stopped = await tools.pikuka__teams__tools__team({ action: "stop", name: "w-one" }); ` +
								`const after = await tools.pikuka__teams__tools__team({ action: "status", name: "w-one" }); ` +
								`return { stopped, after };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: stopped one.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 10 }, () => router as any));

	// Start both workers (one held by its gate, one quick): the lead's turn settles, the tool answers at once.
	const submitted = await h.ask("START-TWO-WORKERS: two workers, one slow one fast.", context);
	assert.equal(submitted.status, "done");
	const result = h.results().find((r) => r.tool === "codemode");
	assert.ok(result && !result.isError, `start result: ${JSON.stringify(result)}`);
	await within(oneStarted.promise, 15_000, "w-one started");

	// The lead is free while w-one is held busy.
	const free = await h.ask("ARE-YOU-FREE while w-one works?", context);
	assert.equal(free.status, "done");
	assert.ok(events.includes("lead-free-while-one-busy"), events.join(" | "));

	// The agent thing's `subagents` list — the pane's rows — carries both workers by name.
	const agents = await until(
		"two worker rows in the agent thing's subagents list",
		15_000,
		() => agentThingOf(h.session),
		(a) => a.subagents.rows.length === 2,
	);
	const names = agents.subagents.rows.map((r) => r.name).sort();
	assert.deepEqual(names, ["w-one", "w-two"]);
	// In the harness no report landed: each row maps to the honest "starting" (a worker that has not reported).
	for (const row of agents.subagents.rows) {
		assert.equal(stateOf(row), "starting", `${row.name}: idle with no activity is starting, not working`);
		assert.ok(agents.subagents.rows.every((r) => ["starting", "working", "finished", "failed", "stopped"].includes(stateOf(r))), "every row maps to one of the pane's states");
	}

	// What the runs really are, as the team tool reads the same RunState the pane holds once reports flow.
	const check = await h.ask("CHECK-WORKERS now.", context);
	assert.equal(check.status, "done");
	const statusText = h.results().filter((r) => r.tool === "codemode").at(-1)?.text ?? "";
	assert.match(statusText, /"state":"working"/, `w-one's run is working: ${statusText}`);
	assert.doesNotMatch(statusText, /"state":"(failed|stopped)"/, "nothing failed or stopped yet");

	// Stop the worker while its run is still held busy (the lead is free to take the stop); the same script
	// reads the status after, as the pane would hold it: the run reports stopped.
	const stopResult = await h.ask("STOP-WORKER-ONE now.", context);
	assert.equal(stopResult.status, "done");
	const stopText = h.results().filter((r) => r.tool === "codemode").at(-1)?.text ?? "";
	assert.match(stopText, /"stopped":true/, `the stop landed: ${stopText}`);
	assert.match(stopText, /"state":"stopped"/, `w-one's run is stopped: ${stopText}`);
	console.log("MONITOR EVIDENCE:", JSON.stringify({ names, events: events.join(" -> ") }));
});
