// Unit tests of the section text (pure): the caps and the normalization. No server.
import assert from "node:assert/strict";
import { it } from "node:test";
import { LINE_MAX, lessonsSectionText, MAX_LESSONS, lessonLine, SECTION_HEAD } from "../sections.ts";

it("no lessons, no section", () => {
	assert.equal(lessonsSectionText([]), undefined);
	assert.equal(lessonsSectionText(["   "]), undefined, "a blank text is no lesson");
});

it("one lesson: the head and its one line", () => {
	const text = lessonsSectionText(["Check the status first."])!;
	assert.ok(text.startsWith(SECTION_HEAD));
	assert.ok(text.includes("Check the status first."));
});

it("a long lesson folds to one line of at most the line cap", () => {
	const long = `word ${"x".repeat(LINE_MAX * 2)}`;
	const line = lessonLine(long);
	assert.ok(line.length <= LINE_MAX, `the line is ${line.length} characters`);
	assert.ok(!line.includes("\n"), "one line");
});

it("control characters never reach the section", () => {
	const line = lessonLine("a\u0000b\u0007c\nd\te");
	assert.ok(!/[\p{Cc}]/u.test(line), "no control characters");
	assert.equal(line, "a b c d e");
});

it("at most the lesson cap, nearest last", () => {
	const texts = Array.from({ length: MAX_LESSONS + 5 }, (_, n) => `lesson ${n}`);
	const text = lessonsSectionText(texts)!;
	const lines = text.split("\n").slice(1);
	assert.equal(lines.length, MAX_LESSONS);
	assert.match(lines.at(-1)!, new RegExp(`lesson ${MAX_LESSONS + 4}`), "the last lines are the nearest");
	assert.doesNotMatch(text, /lesson 0 /, "the oldest beyond the cap is out");
});
