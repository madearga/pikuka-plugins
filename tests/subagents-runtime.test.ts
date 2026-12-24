// Runtime test of Pi Roam's Agent Teams capability via built-in subagents on the installed Pi Roam,
// with the official test harness and a scripted faux model: no network, no paid model, no Pi live data.
//
// Run: tests/run.sh (sets an isolated HOME/XDG/TMPDIR and the install's Node 26).
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
	builtInPlugin,
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const SUBAGENTS = builtInPlugin("subagents");

type Step = (ctx: { messages: readonly { role: string; content: unknown }[] }, model: { id: string }) => unknown;

/** Plain text of a pi-ai message's content blocks. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("");
}

/** The last user-role message's text in a request's context. */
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

/** Waits for a promise with a wall-clock guard; the test's own cases have no product deadline. */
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

let t: TestServer;
let harnesses: TestHarness[] = [];

beforeEach(async () => {
	t = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, context);
	harnesses = [];
});
afterEach(async () => {
	for (const h of harnesses) await h?.close(context).catch(() => {});
	await t?.close(context);
});

/** The faux model provider thing made by the test harness in `workspace`. */
async function providerId(workspace: TestHarness["workspace"]): Promise<string> {
	const rows = await (await thingsStore(t.host, context)).placesIn(workspace, context);
	const faux = rows.find((r) => r.kind === "pi.test-model-provider.faux");
	assert.ok(faux, "the test model provider thing exists in the harness workspace");
	return faux!.thing;
}

it("subagent: spawn returns at once, lead is free while worker runs, worker uses its chosen model, and its report wakes the idle lead", async () => {
	const h = await testHarness(t, { plugins: [SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);

	// Events the scripted model saw, in order.
	const events: string[] = [];
	let workerModel: string | undefined;
	const workerGate = deferred();
	const reportDelivered = deferred();
	const workerStarted = deferred();

	const router = async (
		ctx: { messages: readonly { role: string; content: unknown }[] },
		_options: unknown,
		_state: unknown,
		model: { id: string },
	) => {
		const last = lastUser(ctx);
		if (last.includes("SUBTASK-MARKER")) {
			workerModel = model.id;
			events.push(`worker-request model=${model.id}`);
			workerStarted.resolve();
			await workerGate.promise;
			events.push("worker-answer");
			return fauxAssistantMessage([fauxText("SUBAGENT-DONE: 42")]);
		}
		if (last.includes("ARE-YOU-FREE")) {
			events.push("lead-answered-while-worker-busy");
			return fauxAssistantMessage([fauxText("Lead: yes, free while worker runs.")]);
		}
		if (last.includes("SUBAGENT-DONE") || last.includes("subagent")) {
			events.push("lead-woken-by-worker-report");
			reportDelivered.resolve();
			return fauxAssistantMessage([fauxText("Lead: got the worker report.")]);
		}
		if (last.includes("DELEGATE-NOW")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				events.push("lead-spawns-worker");
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`return await tools.pi__subagents__tools__spawn({ name: "worker-1", ` +
								`task: "SUBTASK-MARKER: compute 6*7 and report.", ` +
								`model: { provider: "${provider}", model: "faux-thinking", thinking: "off" } });`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			events.push("lead-turn-ended-after-spawn");
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};

	// One factory per model request; the router answers every request by its content.
	const steps = Array.from({ length: 8 }, () => router as any);
	h.respond(steps);

	const submitted = await h.ask("DELEGATE-NOW: hand 6*7 to a worker on faux-thinking.", context);
	assert.equal(submitted.status, "done", "the lead's first turn settles without waiting for the worker");
	assert.ok(events.includes("lead-spawns-worker"), events.join(" | "));
	const spawnResult = h.results().find((r) => r.tool === "codemode");
	assert.ok(spawnResult && !spawnResult.isError, `spawn tool result: ${JSON.stringify(spawnResult)}`);
	assert.match(spawnResult!.text, /worker-1/);
	await within(workerStarted.promise, 15_000, "worker started");
	assert.equal(workerModel, "faux-thinking", "the subagent's model request used the chosen model");
	assert.ok(!events.includes("worker-answer"), "worker is still busy (held by its gate)");

	// The lead is free to take another person's message while the subagent is still working.
	const second = await h.ask("ARE-YOU-FREE?", context);
	assert.equal(second.status, "done");
	assert.ok(events.includes("lead-answered-while-worker-busy"), events.join(" | "));

	// Release the worker: its final text must come back to the idle lead as a report (a new run, no polling).
	workerGate.resolve();
	await within(reportDelivered.promise, 20_000, "lead woken by the worker's report");
	// Give the woken run a moment to settle and check no list/answer polling was requested.
	await new Promise((r) => setTimeout(r, 500));
	assert.ok(events.includes("lead-woken-by-worker-report"));
	assert.equal(events.filter((e) => e === "worker-request model=faux-thinking").length, 1);
	assert.match(events[events.length - 1] ?? "", /lead-woken-by-worker-report/);
	assert.ok(events.indexOf("lead-answered-while-worker-busy") < events.indexOf("worker-answer"));
	assert.ok(events.indexOf("worker-answer") < events.indexOf("lead-woken-by-worker-report"));
	// The lead's model was called only for its two turns and the report wake: no poll, no waiting tool.
	assert.equal(events.filter((e) => e === "lead-spawns-worker").length, 1);
	assert.equal(events.filter((e) => e === "lead-answered-while-worker-busy").length, 1);
	assert.equal(events.filter((e) => e === "lead-woken-by-worker-report").length, 1);
	console.log(
		[
			"AGENT-TEAMS EVIDENCE (scripted faux model)",
			`events in order: ${events.join(" -> ")}`,
			`spawn tool result: ${spawnResult!.text.replace(/\n/g, " ")}`,
			`second ask while worker busy: status=${second.status}`,
			`worker model requested: ${workerModel}`,
		].join("\n"),
	);
});

