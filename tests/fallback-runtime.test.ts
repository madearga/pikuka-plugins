// Runtime tests of the Team Orchestrator's opt-in quota fallback (`team fallback`) on the installed Pi Roam with
// the official test harness and a scripted faux model: a worker fails on a verified quota/usage-limit error, the
// lead switches it to the chain's next model and resumes the SAME worker once; stops, non-quota errors, an
// exhausted chain and a blocking allowlist never switch. No network, no paid model, no live Pi Roam data.
// Run: tests/run.sh (alone: tests/run.sh tests/fallback-runtime.test.ts from the repo, or via the copied suite).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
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
import { isQuotaExhaustion, nextInChain, parseChain, parseChainEntry, resumeNote } from "./plugins/teams/fallback.ts";

const SUBAGENTS = builtInPlugin("subagents");
const ROOT = resolve("plugins/teams");

/** A quota/usage-limit exhaustion the way a provider words it (Z.AI plan code 1308 on HTTP 429, plus its text). */
const QUOTA_ERROR = 'HTTP 429 {"error":{"code":1308}}: Monthly usage limit reached';
/** A fast-failing, non-quota provider error (matches neither pi-ai's retryable nor this plugin's quota patterns). */
const NON_QUOTA_ERROR = "permission denied by policy (test)";

type Step = (
	ctx: { messages: readonly { role: string; content: unknown }[] },
	opts: { signal?: AbortSignal } | undefined,
	_state: unknown,
	model: { id: string },
) => unknown;

/** One line per routed model request, for failure triage (node:test captures console.log). */
let trace: string[] = [];

function routerStep(router: Step): Step {
	return async (ctx, opts, state, model) => {
		const last = lastUser(ctx);
		const line = `${model?.id ?? "?"} << ${JSON.stringify(last.slice(0, 90))}`;
		trace.push(line);
		return router(ctx, opts, state, model);
	};
}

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

/** Resolves when `work` settles or `signal` aborts, whichever first (the faux router's abort contract). */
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

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

let t: TestServer;
let harnesses: TestHarness[] = [];
let saved: Record<string, string | undefined> = {};
const FALLBACK_ENVS = ["PIKUKA_TEAMS_CONFIG", "PIKUKA_TEAMS_MODEL_ALLOWLIST", "PIKUKA_TEAMS_FALLBACK_CHAIN"];

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	harnesses = [];
	trace = [];
	saved = {};
	for (const name of FALLBACK_ENVS) saved[name] = process.env[name];
	for (const name of FALLBACK_ENVS) delete process.env[name];
});
afterEach(async () => {
	for (const name of FALLBACK_ENVS) {
		if (saved[name] === undefined) delete process.env[name];
		else process.env[name] = saved[name]!;
	}
	for (const h of harnesses) await h?.close(context).catch(() => {});
	await t?.close(context);
});

async function providerId(workspace: TestHarness["workspace"]): Promise<string> {
	const rows = await (await thingsStore(t.host, context)).placesIn(workspace, context);
	const faux = rows.find((r) => r.kind === "pi.test-model-provider.faux");
	assert.ok(faux, "the test model provider thing exists in the harness workspace");
	return faux!.thing;
}

/** A lead turn's codemode result text (the last one, or the last one containing `include`). */
function codemodeText(h: TestHarness, include?: string): string {
	const all = h.results().filter((r) => r.tool === "codemode");
	const result = include ? all.findLast((r) => r.text.includes(include)) : all[all.length - 1];
	assert.ok(result && !result.isError, `codemode result${include ? ` (${include})` : ""}: ${JSON.stringify({ all, trace })}`);
	return result!.text;
}

// --- Pure rules -------------------------------------------------------------

it("fallback rules: quota text is verified, non-quota and transient throttle text is not", () => {
	for (const text of [
		`Failed: model_error. ${QUOTA_ERROR}`,
		"Failed: model_error. GoUsageLimitError: plan exhausted",
		"Failed: model_error. FreeUsageLimitError",
		"Failed: model_error. insufficient_quota: check your billing",
		"Failed: model_error. quota exceeded for this key",
		"Failed: model_error. out of budget",
		"Failed: model_error. You reached your monthly allowance",
	]) {
		assert.ok(isQuotaExhaustion(text), `quota match: ${text}`);
	}
	for (const text of [
		undefined,
		"",
		"Failed: model_error. rate limit exceeded, retry after 2s",
		"Failed: model_error. 429 too many requests",
		"Failed: model_error. the provider is overloaded",
		`Failed: model_error. ${NON_QUOTA_ERROR}`,
		"Failed: no_model. Model p/m is not available",
		"Failed: interrupted. The host stopped while the model was answering",
		"The user stopped this subagent.",
	]) {
		assert.ok(!isQuotaExhaustion(text), `no quota match: ${text}`);
	}
});

it("fallback rules: chain parsing is strict and nextInChain advances then stops", () => {
	assert.deepEqual(parseChainEntry(" p/m "), { provider: "p", model: "m" });
	assert.deepEqual(parseChainEntry("p/m/sub-id"), { provider: "p", model: "m/sub-id" });
	assert.throws(() => parseChainEntry("nomodel"), /provider\/model/);
	assert.throws(() => parseChainEntry("/m"), /provider\/model/);
	assert.throws(() => parseChainEntry("p/"), /provider\/model/);
	assert.deepEqual(parseChain(["a/1", "b/2"]), [
		{ provider: "a", model: "1" },
		{ provider: "b", model: "2" },
	]);
	assert.throws(() => parseChain(["a/1", "a/1"]), /unique/);
	const chain = parseChain(["a/1", "b/2"]);
	assert.deepEqual(nextInChain(chain, { provider: "a", model: "1" }), {
		next: { provider: "b", model: "2" },
		index: 0,
	});
	assert.equal(nextInChain(chain, { provider: "b", model: "2" }), undefined, "the last entry has no next");
	assert.equal(nextInChain(chain, { provider: "x", model: "9" }), undefined, "a model outside the chain has no next");
	assert.equal(nextInChain(chain, null), undefined);
	assert.match(resumeNote({ provider: "p", model: "m" }), /p\/m/);
	assert.match(resumeNote({ provider: "p", model: "m" }), /Do not redo side effects/);
});

// --- Runtime ----------------------------------------------------------------

it("fallback: a verified quota failure switches the same worker to the chain's next model once and it finishes", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	process.env.PIKUKA_TEAMS_FALLBACK_CHAIN = `${provider}/faux-thinking,${provider}/faux-1`;
	const workerModels: string[] = [];
	const resumeNotes: string[] = [];
	const workerFirstRequest = deferred();
	const workerSecondAnswer = deferred();
	const leadFinalSeen = deferred();

	const router: Step = routerStep(async (ctx, _o, _s, model) => {
		const last = lastUser(ctx);
		if (last.includes("Your model was switched to")) {
			resumeNotes.push(last);
			// The second run may only answer once the lead's fallback turn settled (it resolves this).
			await within(workerSecondAnswer.promise, 20_000, "second worker answer");
			workerModels.push(model.id);
			return fauxAssistantMessage([fauxText("FB-RESULT-9")]);
		}
		if (last.includes("FB-SUBTASK")) {
			workerModels.push(model.id);
			workerFirstRequest.resolve();
			return fauxAssistantMessage([fauxText("unreachable")], { stopReason: "error", errorMessage: QUOTA_ERROR });
		}
		if (last.includes("DELEGATE-FALLBACK")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const started = await tools.pikuka__teams__tools__team({ action: "start", name: "fb-1", ` +
								`task: "FB-SUBTASK: compute 4+5 and report.", provider: "${provider}", model: "faux-thinking" });` +
								`const status = await tools.pikuka__teams__tools__team({ action: "status", name: "fb-1" });` +
								`return { started, status };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		if (last.includes("Failed: model_error")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const first = await tools.pikuka__teams__tools__team({ action: "fallback", name: "fb-1" });` +
								`let second; try { second = await tools.pikuka__teams__tools__team({ action: "fallback", name: "fb-1" }); } ` +
								`catch (e) { second = "REFUSED:" + e.message; } ` +
								`return { first, second };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			workerSecondAnswer.resolve();
			return fauxAssistantMessage([fauxText("Lead: fallback done.")]);
		}
		if (last.includes("FB-RESULT-9")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const status = await tools.pikuka__teams__tools__team({ action: "status", name: "fb-1" });` +
								`const listed = await tools.pikuka__teams__tools__team({ action: "list" });` +
								`return { status, workerCount: listed.agents.length, names: listed.agents.map(a => a.name) };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
				}
			leadFinalSeen.resolve();
			return fauxAssistantMessage([fauxText("Lead: final result seen.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	});
	h.respond(Array.from({ length: 10 }, () => router as any));

	const submitted = await h.ask("DELEGATE-FALLBACK: hand 4+5 to a worker.", context);
	assert.equal(submitted.status, "done");
	await within(workerFirstRequest.promise, 15_000, "worker first request");
	assert.equal(workerModels[0], "faux-thinking");
	await within(workerSecondAnswer.promise, 30_000, "worker second answer");
	await within(leadFinalSeen.promise, 30_000, `lead final turn; trace: ${trace.join(" | ")}`);

	// The second fallback (same failure, resume not yet seen to start) never performed a second switch.
	const fallbackText = codemodeText(h, "resumed");
	assert.equal((fallbackText.match(/"resumed":true/g) ?? []).length, 1, `exactly one resume: ${fallbackText}`);
	assert.match(fallbackText, /faux-thinking/);
	assert.match(fallbackText, /faux-1/);
	assert.match(fallbackText, /"attemptsLeft":0/);
	assert.match(fallbackText, /REFUSED:/);
	assert.equal(workerModels.length, 2, `exactly two worker requests: ${workerModels.join(",")}`);
	assert.equal(workerModels[1], "faux-1", "the resumed run uses the chain's next model");
	assert.equal(resumeNotes.length, 1, `exactly one resume note was sent: ${resumeNotes.length}`);
	await new Promise((r) => setTimeout(r, 500));
	const finalText = codemodeText(h, "workerCount");
	assert.match(finalText, /FB-RESULT-9/, "the same worker's result reached the lead");
	assert.match(finalText, /"workerCount":1/, "still the one worker (resumed, not respawned)");
	assert.match(finalText, /"names":\["fb-1"\]/, "the list holds exactly fb-1");
	console.log("FALLBACK EVIDENCE quota->success:", JSON.stringify({ workerModels, resumeNotes: resumeNotes.length }));
});

it("fallback: a non-quota failure never switches and never sends", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	process.env.PIKUKA_TEAMS_FALLBACK_CHAIN = `${provider}/faux-thinking,${provider}/faux-1`;
	const workerModels: string[] = [];
	const workerGate = deferred();
	const workerFirstRequest = deferred();
	const workerRequestDone = deferred();
	const refusalSeen = deferred();

	const router: Step = async (ctx, _o, _s, model) => {
		const last = lastUser(ctx);
		if (last.includes("FB-SUBTASK")) {
			workerModels.push(model.id);
			workerFirstRequest.resolve();
			await workerGate.promise;
			workerRequestDone.resolve();
			return fauxAssistantMessage([fauxText("unreachable")], { stopReason: "error", errorMessage: NON_QUOTA_ERROR });
		}
		if (last.includes("DELEGATE-FALLBACK")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const started = await tools.pikuka__teams__tools__team({ action: "start", name: "fb-2", ` +
								`task: "FB-SUBTASK: compute 1+1.", provider: "${provider}", model: "faux-thinking" });` +
								`return { started };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		if (last.includes("Failed: model_error")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`let fb; try { fb = await tools.pikuka__teams__tools__team({ action: "fallback", name: "fb-2" }); } ` +
								`catch (e) { fb = "REFUSED:" + e.message; } ` +
								`const status = await tools.pikuka__teams__tools__team({ action: "status", name: "fb-2" });` +
								`return { fb, status };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			refusalSeen.resolve();
			return fauxAssistantMessage([fauxText("Lead: refusal seen.")]);
		}
		if (last.includes("FB-DONE-NONQUOTA")) {
			return fauxAssistantMessage([fauxText("Lead: done non-quota.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 8 }, () => router as any));

	await h.ask("DELEGATE-FALLBACK: hand 1+1 to a worker.", context);
	await within(workerFirstRequest.promise, 15_000, "worker first request");
	workerGate.resolve();
	await within(workerRequestDone.promise, 15_000, "worker failed fast");
	await within(refusalSeen.promise, 20_000, "lead's refusal turn");

	const text = codemodeText(h, "REFUSED");
	assert.match(text, /REFUSED.*not a verified quota\/usage-limit exhaustion/);
	assert.match(text, /faux-thinking/, "the worker's model is unchanged");
	assert.ok(!text.includes("faux-1"), "no switch happened");
	assert.equal(workerModels.length, 1, `exactly one worker request: ${workerModels.join(",")}`);
	await h.ask("FB-DONE-NONQUOTA wrap up.", context);
});

it("fallback: a stopped worker is never switched", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	process.env.PIKUKA_TEAMS_FALLBACK_CHAIN = `${provider}/faux-thinking,${provider}/faux-1`;
	const workerGate = deferred();
	const workerFirstRequest = deferred();

	const router: Step = async (ctx, opts, _s, model) => {
		const last = lastUser(ctx);
		if (last.includes("FB-SUBTASK")) {
			workerFirstRequest.resolve();
			const aborted = await abortable(opts?.signal, workerGate.promise);
			if (aborted) return fauxAssistantMessage([fauxText("")], { stopReason: "aborted" });
			return fauxAssistantMessage([fauxText("FB-DONE-STOP")]);
		}
		if (last.includes("DELEGATE-FALLBACK")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const started = await tools.pikuka__teams__tools__team({ action: "start", name: "fb-3", ` +
								`task: "FB-SUBTASK: wait.", provider: "${provider}", model: "faux-thinking" });` +
								`return { started };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		if (last.includes("STOP-AND-TRY-FALLBACK")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const stopped = await tools.pikuka__teams__tools__team({ action: "stop", name: "fb-3" });` +
								`let fb; try { fb = await tools.pikuka__teams__tools__team({ action: "fallback", name: "fb-3" }); } ` +
								`catch (e) { fb = "REFUSED:" + e.message; } ` +
								`return { stopped, fb };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			workerGate.resolve();
			return fauxAssistantMessage([fauxText("Lead: stop refusal seen.")]);
		}
		if (last.includes("FB-DONE-STOP")) {
			return fauxAssistantMessage([fauxText("Lead: done stop.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 8 }, () => router as any));

	await h.ask("DELEGATE-FALLBACK: hand a waiting task to a worker.", context);
	await within(workerFirstRequest.promise, 15_000, "worker first request");
	await h.ask("STOP-AND-TRY-FALLBACK: stop it, then try fallback.", context);
	const text = codemodeText(h, "REFUSED");
	assert.match(text, /"stopped":true/);
	assert.match(text, /REFUSED.*never overrides a stop/);
	assert.ok(!text.includes("faux-1"), "no switch happened");
	await new Promise((r) => setTimeout(r, 300));
	await h.ask("FB-DONE-STOP wrap up.", context);
});

it("fallback: a chain with no next entry refuses (exhausted), and a worker outside the chain refuses", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	process.env.PIKUKA_TEAMS_FALLBACK_CHAIN = `${provider}/faux-1`;
	const workerModels: string[] = [];
	const workerGate = deferred();
	const workerFirstRequest = deferred();
	const workerDone = deferred();
	const refusalSeen = deferred();

	const router: Step = async (ctx, _o, _s, model) => {
		const last = lastUser(ctx);
		if (last.includes("FB-SUBTASK")) {
			workerModels.push(model.id);
			workerFirstRequest.resolve();
			await workerGate.promise;
			workerDone.resolve();
			return fauxAssistantMessage([fauxText("unreachable")], { stopReason: "error", errorMessage: QUOTA_ERROR });
		}
		if (last.includes("DELEGATE-FALLBACK")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const started = await tools.pikuka__teams__tools__team({ action: "start", name: "fb-4", ` +
								`task: "FB-SUBTASK: compute 2+2.", provider: "${provider}", model: "faux-1" });` +
								`return { started };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		if (last.includes("Failed: model_error")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`let fb; try { fb = await tools.pikuka__teams__tools__team({ action: "fallback", name: "fb-4" }); } ` +
								`catch (e) { fb = "REFUSED:" + e.message; } ` +
								`return { fb };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			refusalSeen.resolve();
			return fauxAssistantMessage([fauxText("Lead: exhaustion refusal seen.")]);
		}
		if (last.includes("FB-DONE-EXHAUSTED")) {
			return fauxAssistantMessage([fauxText("Lead: done exhausted.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 8 }, () => router as any));

	await h.ask("DELEGATE-FALLBACK: hand 2+2 to a worker on the chain's last model.", context);
	await within(workerFirstRequest.promise, 15_000, "worker first request");
	workerGate.resolve();
	await within(workerDone.promise, 15_000, "worker failed fast");
	await within(refusalSeen.promise, 20_000, "lead's refusal turn");

	const text = codemodeText(h, "REFUSED");
	assert.match(text, /REFUSED.*(chain's last entry|exhausted)/);
	assert.equal(workerModels.length, 1, "no resume was sent");
	await h.ask("FB-DONE-EXHAUSTED wrap up.", context);
});

it("fallback: the next chain model outside the allowlist is refused, fail closed", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	const provider = await providerId(h.workspace);
	const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fallback-cfg-"));
	writeFileSync(
		join(dir, "pikuka.teams.json"),
		JSON.stringify({ models: [`${provider}/faux-thinking`], fallbackChain: [`${provider}/faux-thinking`, `${provider}/faux-1`] }),
	);
	process.env.PIKUKA_TEAMS_CONFIG = join(dir, "pikuka.teams.json");
	const workerModels: string[] = [];
	const workerGate = deferred();
	const workerFirstRequest = deferred();
	const workerDone = deferred();
	const refusalSeen = deferred();

	const router: Step = async (ctx, _o, _s, model) => {
		const last = lastUser(ctx);
		if (last.includes("FB-SUBTASK")) {
			workerModels.push(model.id);
			workerFirstRequest.resolve();
			await workerGate.promise;
			workerDone.resolve();
			return fauxAssistantMessage([fauxText("unreachable")], { stopReason: "error", errorMessage: QUOTA_ERROR });
		}
		if (last.includes("DELEGATE-FALLBACK")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`const started = await tools.pikuka__teams__tools__team({ action: "start", name: "fb-5", ` +
								`task: "FB-SUBTASK: compute 3+3.", provider: "${provider}", model: "faux-thinking" });` +
								`return { started };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: worker started.")]);
		}
		if (last.includes("Failed: model_error")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`let fb; try { fb = await tools.pikuka__teams__tools__team({ action: "fallback", name: "fb-5" }); } ` +
								`catch (e) { fb = "REFUSED:" + e.message; } ` +
								`return { fb };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			refusalSeen.resolve();
			return fauxAssistantMessage([fauxText("Lead: allowlist refusal seen.")]);
		}
		if (last.includes("FB-DONE-ALLOWLIST")) {
			return fauxAssistantMessage([fauxText("Lead: done allowlist.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 8 }, () => router as any));

	await h.ask("DELEGATE-FALLBACK: hand 3+3 to a worker.", context);
	await within(workerFirstRequest.promise, 15_000, "worker first request");
	workerGate.resolve();
	await within(workerDone.promise, 15_000, "worker failed fast");
	await within(refusalSeen.promise, 20_000, "lead's refusal turn");

	const text = codemodeText(h, "REFUSED");
	assert.match(text, /REFUSED.*not allowed by the allowlist/);
	assert.equal(workerModels.length, 1, "no resume was sent");
	await h.ask("FB-DONE-ALLOWLIST wrap up.", context);
});

it("fallback: a miswritten chain fails closed at every team call", async () => {
	const h = await testHarness(t, { plugins: [ROOT, SUBAGENTS], settings: "agent thing" }, context);
	harnesses.push(h);
	process.env.PIKUKA_TEAMS_FALLBACK_CHAIN = "just-a-model-no-slash";

	const router: Step = async (ctx) => {
		const last = lastUser(ctx);
		if (last.includes("BADCHAIN-TEST")) {
			if (!hasAssistantToolCallAfterLastUser(ctx)) {
				return fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code:
								`let listed; try { listed = await tools.pikuka__teams__tools__team({ action: "list" }); } ` +
								`catch (e) { listed = "REFUSED:" + e.message; } ` +
								`return { listed };`,
						}),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("Lead: bad chain refused.")]);
		}
		throw new Error(`unrouted request: ${last.slice(0, 200)}`);
	};
	h.respond(Array.from({ length: 4 }, () => router as any));

	await h.ask("BADCHAIN-TEST: try team list with a bad chain.", context);
	const text = codemodeText(h);
	assert.match(text, /REFUSED.*must be provider\/model/);
});
