// The pikuka.memory plugin on a session's worker: the agents' tools and the lessons' prompt section.
//
// No tool writes a lesson directly. `remember` proposes a new lesson, `revise` proposes new text for one,
// `forget` proposes emptying one (the owner removes the thing itself, if they want it gone for good). Each tool
// raises `Proposal` from its own call (`raisedBy: "agents"`, its card under the call), parks on `RequestSettled`,
// and applies the change only when the settlement says a person with Edit answered yes — as the agents, whose
// ticks the things layer checks again at the apply. A decline, an expiry or a closed request refuses the call: a
// proposal is never its own approval, and a request has no agent answer path. The call's memo keeps its one
// request, so a wake, a reload or a restart raises nothing twice and decides by the one answer.
//
// The section (`thingHarness`) lists the lessons the agents hold, nearest last, folded to one capped line each
// (`sections.ts`). Only held lessons are in it: what the agents do not hold, they never see.
import {
	type Context,
	defineFacet,
	forbidden,
	type JsonValue,
	obj,
	opt,
	type RequestId,
	str,
	withTicks,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { chord, RequestSettled, type RequestSettledValue, raiseAsAgents, withRequestInvocation, type ToolExecutionApi, type ToolPark } from "@earendil-works/pi-roam/v1/worker";
import {
	againAll,
	againWhen,
	answered,
	defineTool,
	getThingWith,
	MAKER_NOTE,
	makeAsAgents,
	type SessionObjects,
	thingHarness,
	thingTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { LESSON_MAX, LessonId, LessonKind, Proposal, REASON_MAX } from "./contract.ts";
import { memoryPlugin } from "./plugin.ts";
import { lessonsSectionText, SECTION_KEY } from "./sections.ts";

/** Why the request is raised, as its card and the Inbox show it. */
const WHY = "The agent proposes a change to this place's approved memories.";

/** What a proposal call asked about: its one request. */
type Asked = { readonly request: RequestId };

/** The memo of a proposal call holding its `Asked`. */
const ASKED = memoryPlugin.id("asked");

/** The api a tool's execute gets, typed loosely so the helpers serve all three tools. */
type ToolApi = ToolExecutionApi<JsonValue, JsonValue>;

/** A raise's input, as the request type's schemas take it (checked again by the Things store). */
type ProposalInput = {
	action: "add" | "revise" | "forget";
	text?: string;
	lesson?: string;
	workspace?: string;
	reason?: string;
};

export default defineFacet((_host, self) => {
	thingTools(self, LessonKind, {
		description: "Lessons: memories for a place, in effect only after a person approves them.",
		tools: ({ here }) => [remember(here), revise(), forget()],
	});
	thingHarness(self, LessonKind, (held) => {
		const reads = held.flatMap((lesson) => {
			const read = withTicks(lesson.ref, "read");
			return read === undefined ? [] : [read];
		});
		if (reads.length === 0) return {};
		return {
			prompt: [{ key: SECTION_KEY, render: () => lessonsSectionText(reads.map((read) => read.text.value)) }],
			// Each text as it is: a change gives the part again with the new text.
			again: againAll(...reads.map((read) => againWhen([read.text], (text) => text))),
		};
	});
});

/** The lesson thing's name: the first words of its text, as a card shows it. */
function nameOf(text: string): string {
	const name = text.replace(/\s+/g, " ").trim().slice(0, 80);
	return name.length === 0 ? "Lesson" : name;
}

/** The call parks until `request` settles (Things wakes it: the type's `notice: false`). */
function parked(request: RequestId): ToolPark {
	return { kind: "sleep", signals: [RequestSettled.key(request)] };
}

/** Whether a settlement says approve: resolved with `{ approve: true }`. */
function approved({ status, result }: RequestSettledValue): boolean {
	return (
		status === "resolved" &&
		typeof result === "object" &&
		result !== null &&
		"approve" in result &&
		result.approve === true
	);
}

/** What the agent is told when its proposal did not take effect. */
function refusal({ status }: Pick<RequestSettledValue, "status">): never {
	if (status === "expired") throw forbidden("memory: nobody approved this proposal in time");
	if (status === "closed") throw forbidden("memory: the proposal was closed without an answer");
	throw forbidden("memory: a person declined this proposal; nothing was written");
}

/** The one proposal of this call: raised once, then only read (a wake, a reload, a restart never raise again). */
async function askFor(api: ToolApi, input: ProposalInput, context: Context): Promise<Asked> {
	const asked = await api.memo<Asked>(ASKED, context);
	if (asked !== undefined) return asked;
	const receipt = await raiseAsAgents(
		Proposal,
		{ input, why: WHY },
		withRequestInvocation({ conversationId: api.conversationId, callId: api.callId, taskId: api.taskId }, context),
	);
	// Closed with no wake to come (its session archived while it waited): refused, never parked for good.
	if (receipt.status !== "open" && receipt.status !== "resolved") refusal({ status: receipt.status });
	const mine: Asked = { request: receipt.request };
	await api.memo<Asked>(ASKED, mine, context);
	return mine;
}

/** The settlement of the call's proposal: `undefined` while it waits, then the value the answer decided. */
async function settledOf(api: ToolApi, asked: Asked, context: Context): Promise<RequestSettledValue | undefined> {
	const settled = await api.readSignal(RequestSettled, asked.request, context);
	// Durable wraps a signal's delivered value (`{ kind: "value", value }`); anything else: none yet.
	if (settled !== null && typeof settled === "object" && "kind" in settled && settled.kind === "value")
		return (settled as { kind: "value"; value: RequestSettledValue }).value;
	return undefined;
}

/** `pikuka__memory__lesson__remember`: proposes a new lesson. */
function remember(here: SessionObjects["here"]) {
	return defineTool({
		name: "remember",
		direct: true,
		description:
			`Proposes a new lesson for a place (${WORKSPACE_FROM}; your session by default — a lesson of a place ` +
			"holds in every session below it). The call waits until a person with Edit answers: approved, the " +
			`lesson exists and joins this place's prompts; declined, nothing is written. ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			text: str({ min: 1, max: LESSON_MAX }),
			reason: opt(str({ max: REASON_MAX })),
		}),
		structuredOutputSchema: obj({ proposal: str(), outcome: str() }),
		execute: async ({ workspace, text, reason }, api, context) => {
			const asked = await askFor(api, { action: "add", text, workspace, reason }, context);
			const settled = await settledOf(api, asked, context);
			if (settled === undefined) return parked(asked.request);
			if (!approved(settled)) refusal(settled);
			const lesson = await chord(
				(ctx) => makeAsAgents(here, workspace, LessonKind, { name: nameOf(text), input: { text } }, ctx),
				context,
			);
			return answered({ proposal: asked.request, outcome: `approved; lesson ${lesson} remembers this` });
		},
	});
}

/** `pikuka__memory__lesson__revise`: proposes new text for a lesson. */
function revise() {
	return defineTool({
		name: "revise",
		direct: true,
		description:
			`Proposes new text for a lesson you can read (\`lesson\` from ` +
			"`pi__things__workspace__things`). The call waits until a person with Edit answers: approved, the " +
			"lesson's text is replaced; declined, it stays as it is.",
		parameters: obj({
			lesson: LessonId,
			text: str({ min: 1, max: LESSON_MAX }),
			reason: opt(str({ max: REASON_MAX })),
		}),
		structuredOutputSchema: obj({ proposal: str(), outcome: str() }),
		execute: async ({ lesson, text, reason }, api, context) => {
			// Read first: an unknown lesson refuses before anyone is asked, and the proposal is about a lesson seen.
			await chord(async (ctx) => {
				await getThingWith(LessonKind, lesson, "read", ctx);
			}, context);
			const asked = await askFor(api, { action: "revise", lesson, text, reason }, context);
			const settled = await settledOf(api, asked, context);
			if (settled === undefined) return parked(asked.request);
			if (!approved(settled)) refusal(settled);
			await chord(async (ctx) => {
				const writing = await getThingWith(LessonKind, lesson, "write", ctx);
				await writing.setText({ text }, ctx);
			}, context);
			return answered({ proposal: asked.request, outcome: `approved; lesson ${lesson} revised` });
		},
	});
}

/** `pikuka__memory__lesson__forget`: proposes emptying a lesson. */
function forget() {
	return defineTool({
		name: "forget",
		direct: true,
		description:
			`Proposes forgetting a lesson you can read (\`lesson\` from ` +
			"`pi__things__workspace__things`): its text is emptied, so no prompt lists it any more. The call waits " +
			"until a person with Edit answers; declined, the lesson stays.",
		parameters: obj({ lesson: LessonId, reason: opt(str({ max: REASON_MAX })) }),
		structuredOutputSchema: obj({ proposal: str(), outcome: str() }),
		execute: async ({ lesson, reason }, api, context) => {
			await chord(async (ctx) => {
				await getThingWith(LessonKind, lesson, "read", ctx);
			}, context);
			const asked = await askFor(api, { action: "forget", lesson, reason }, context);
			const settled = await settledOf(api, asked, context);
			if (settled === undefined) return parked(asked.request);
			if (!approved(settled)) refusal(settled);
			await chord(async (ctx) => {
				const writing = await getThingWith(LessonKind, lesson, "write", ctx);
				await writing.setText({ text: "" }, ctx);
			}, context);
			return answered({ proposal: asked.request, outcome: `approved; lesson ${lesson} forgotten` });
		},
	});
}
