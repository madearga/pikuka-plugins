// A lesson's line in the prompt: the pure text shaping the section renders. No imports, so the tests and the
// worker facet share it.
//
// Rules (docs/core.md §5, pilot memory): at most 40 lessons, one line each, at most 240 characters a line, no
// control characters. Held things come nearest last, so the section's last lines are the lessons in effect.

/** The most lessons one section lists. */
export const MAX_LESSONS = 40;

/** The most characters one lesson's line keeps. */
export const LINE_MAX = 240;

/** The section's key (Durable's: letters, digits, dashes and underscores only). */
export const SECTION_KEY = "pikuka-memory-lessons";

/** The section's head: one sentence that stands alone. */
export const SECTION_HEAD =
	"Lessons approved for this place (a lesson above holds below it; the last lines are the nearest):";

/** One lesson's text as one line: control characters gone, whitespace folded, at most `LINE_MAX` characters. */
export function lessonLine(text: string): string {
	const plain = text.replace(/[\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim();
	return plain.length > LINE_MAX ? `${plain.slice(0, LINE_MAX - 1)}…` : plain;
}

/** The section's text: its head and the last `MAX_LESSONS` lessons, one line each; `undefined` with no lesson. */
export function lessonsSectionText(texts: readonly string[]): string | undefined {
	const lines = texts.filter((text) => text.replace(/\s+/g, "").length > 0).slice(-MAX_LESSONS).map(lessonLine);
	if (lines.length === 0) return undefined;
	return [SECTION_HEAD, ...lines].join("\n");
}
