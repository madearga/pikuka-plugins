// The pikuka.memory plugin's contract. Data only: every facet imports it.
//
// - `LessonKind` (`pikuka.memory.lesson`): one approved lesson, its `text`. A lesson's place is its scope: Pi is
//   everywhere, a project's workspace is that project, a session's workspace is that session. Sessions below hold
//   a lesson by the native holds, and nobody reads what they do not hold. People with Editor make one and change
//   it; agents never write one themselves: they propose (`Proposal`), and the write happens only after a person
//   with Edit answers yes. The text lives in a versioned value per lesson (`server.ts`).
// - `Proposal` (`pikuka.memory.proposal`): the request a person answers on its card or in their Inbox: add a
//   lesson, revise its text, or forget it (an empty text). Raised by the session's agents from the parked tool
//   call (`raisedBy: "agents"`, `workerRaise: true`, `notice: false`), so its card shows under that call and its
//   settlement wakes the call (`RequestSettled`). `answeredBy` Editor: only a person with Edit answers it; a
//   request has no agent answer path, so the proposing agents can never approve their own proposal.

import {
	bool,
	editor,
	type IdOf,
	method,
	obj,
	oneOf,
	opt,
	participant,
	str,
	viewer,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { memoryPlugin } from "./plugin.ts";

/** The longest lesson text, in characters. */
export const LESSON_MAX = 2_000;

/** The longest reason a proposal carries, in characters. */
export const REASON_MAX = 400;

/** A lesson's text as it is stored and served (an empty text is a forgotten lesson). */
export const LessonText = str({ max: LESSON_MAX });

/** One lesson: its text. Everyone who holds it reads it; Write changes it (people with Edit, agents after a yes). */
export const LessonKind = memoryPlugin.thing("lesson", {
	version: 1,
	make: { atLeast: editor },
	state: { text: LessonText },
	methods: {
		/** Replaces the lesson's text (an empty text forgets the lesson). */
		setText: method(obj({ text: LessonText })),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["text"], atLeast: viewer },
		write: { label: messages.message("tickWrite"), gives: ["read", "setText"], atLeast: participant },
		edit: { label: messages.message("tickEdit"), for: "people", gives: ["read", "setText"], atLeast: editor },
	},
	input: obj({ text: str({ min: 1, max: LESSON_MAX }) }),
});

/** A lesson's id. */
export type LessonId = IdOf<typeof LessonKind>;
export const LessonId = str<LessonId>();

/** What a proposal asks for: a new lesson, new text for one, or an empty text (forget it). */
export const Action = oneOf("add", "revise", "forget");

/** The first words of a proposal's description, as its card shows them. */
const VERB: Record<string, string> = {
	add: "Remember",
	revise: "Revise a lesson to",
	forget: "Forget a lesson",
};

/** A memory proposal a person answers: `add` carries `text`, `revise`/`forget` carry `lesson`. */
export const Proposal = memoryPlugin.request("proposal", {
	version: 1,
	input: obj({
		action: Action,
		text: opt(str({ min: 1, max: LESSON_MAX })),
		lesson: opt(LessonId),
		/** Where an `add` makes its lesson; none: the proposing session's own workspace. */
		workspace: opt(WorkspaceId),
		reason: opt(str({ max: REASON_MAX })),
	}),
	answer: obj({ approve: bool() }),
	answeredBy: { atLeast: editor },
	// Raised by the session's agents from the call the tool parks: its card shows under that call.
	raisedBy: "agents",
	workerRaise: true,
	// The parked call learns the answer itself (`RequestSettled`): no status entry, so no turn of its own.
	notice: false,
	title: messages.message("requestTitle"),
	describe: ({ action, text, lesson, reason }) => {
		const what =
			action === "add"
				? `Remember: ${text ?? ""}`
				: action === "revise"
					? `${VERB.revise} ${text ?? ""} (lesson ${lesson ?? ""})`
					: `${VERB.forget} ${lesson ?? ""}`;
		return reason === undefined ? what : `${what} — because: ${reason}`;
	},
	waiting: messages.message("waiting"),
});
