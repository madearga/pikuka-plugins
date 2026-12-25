// The fallback's pure rules: which failure texts are verified quota/usage-limit exhaustion, and how an explicit
// opt-in model chain is parsed and advanced. No Pi Roam import: the runtime test reads these directly
// (tests/fallback-runtime.test.ts), and `worker.ts` wraps thrown errors as tool refusals.

/** One chain entry, in provider/model form as the session's model catalog names them. */
export type ChainEntry = { provider: string; model: string };

/**
 * Verified quota/usage-limit exhaustion: a provider saying its account or plan budget is spent. Transient
 * throttles (bare "429", "rate limit", "too many requests", "overloaded") are retried natively by the run
 * itself and are NOT here, so the fallback never fires on them. Kept strict on purpose: a miss means the
 * lead resumes by hand; a wrong match switches a worker without cause.
 */
const QUOTA_PATTERN = new RegExp(
	[
		// OpenCode Go / free-tier subscription limits (pi-ai's non-retryable list).
		"GoUsageLimitError",
		"FreeUsageLimitError",
		"Monthly usage limit reached",
		// Generic quota/budget/billing exhaustion (OpenAI's `insufficient_quota`, gateway wording).
		"insufficient_quota",
		"out of budget",
		"quota exceeded",
		"billing",
		// Account/plan usage limits that reset after hours, not seconds.
		"usage.?limit",
		// Zhipu/Z.ai (open.bigmodel.cn) plan limit: error code 1308 on HTTP 429.
		'"code"\\s*:\\s*"?1308(?![0-9])',
		// Google AI Ultra monthly allowance.
		"reached (?:your monthly|today's) .*?(?:allowance|limit)",
	].join("|"),
	"i",
);

/** Whether a failure's text is a verified quota/usage-limit exhaustion (undefined or empty: no). */
export function isQuotaExhaustion(text: string | undefined): boolean {
	if (text === undefined || text === "") return false;
	return QUOTA_PATTERN.test(text);
}

/**
 * Parses one `provider/model` chain entry (first '/' splits; a model id may carry more). Throws on anything
 * else, so a miswritten chain fails closed at config load instead of switching nothing at run time.
 */
export function parseChainEntry(entry: string): ChainEntry {
	const trimmed = entry.trim();
	const cut = trimmed.indexOf("/");
	if (cut <= 0 || cut === trimmed.length - 1) {
		throw new Error(`fallback chain entry ${JSON.stringify(entry)} must be provider/model`);
	}
	return { provider: trimmed.slice(0, cut), model: trimmed.slice(cut + 1) };
}

/** Parses a whole chain; entries must be unique (a duplicate would make "next" ambiguous). */
export function parseChain(entries: readonly string[]): ChainEntry[] {
	const chain = entries.map(parseChainEntry);
	const seen = new Set(chain.map((e) => `${e.provider}/${e.model}`));
	if (seen.size !== chain.length) {
		throw new Error("fallback chain entries must be unique");
	}
	return chain;
}

/** Whether `chain` has an entry after `current`'s; answers it and its index. */
export function nextInChain(
	chain: readonly ChainEntry[],
	current: { provider: string; model: string } | null | undefined,
): { next: ChainEntry; index: number } | undefined {
	if (current === null || current === undefined) return undefined;
	const index = chain.findIndex((e) => e.provider === current.provider && e.model === current.model);
	if (index < 0 || index + 1 >= chain.length) return undefined;
	return { next: chain[index + 1]!, index };
}

/** The resume message sent to a switched worker: continue once, never redo finished side effects. */
export function resumeNote(to: ChainEntry): string {
	return (
		`Your model was switched to ${to.provider}/${to.model} because the previous provider reported its ` +
		"usage limit (quota) exhausted. Continue your task from where it stopped. Do not redo side effects " +
		"that already succeeded; verify what is already done before repeating anything. " +
		"Report your result when finished."
	);
}
