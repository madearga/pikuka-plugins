// The pikuka.memory plugin on the server: the proposal request's type, and the lesson kind backed by a versioned
// value per lesson (its text, `thingValue` — the store of record, versioned like every stored value). No store of
// the plugin's own: the things layer keeps the lessons' rows.
import { defineFacet, str } from "@earendil-works/pi-roam/v1";
import { serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { LESSON_MAX, LessonKind, LessonText, Proposal } from "./contract.ts";
import { memoryPlugin } from "./plugin.ts";

/** A lesson's text, a value per lesson. Named apart from the kind: a kind and a value of one plugin can't share a name. */
const LessonValue = memoryPlugin.thingValue(LessonKind, "text", {
	version: 1,
	schema: str({ max: LESSON_MAX }),
	empty: "",
});

export default defineFacet((host, self) => {
	serveRequestTypes(self, [Proposal]);
	thingServer(host, LessonKind, {
		values: [LessonValue],
		implement: ({ thing, self }) => {
			const text = LessonValue.at(self, thing);
			return {
				text: () => text.value,
				setText: ({ text: next }, ctx) => text.update(() => next, ctx),
			};
		},
		/** A lesson made with its text starts with it; the make input checked it (1 to `LESSON_MAX` characters). */
		making: async ({ thing, input }, ctx) => {
			await LessonValue.start(thing, input.text, ctx);
		},
	});
});
