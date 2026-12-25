// Team Orchestrator on a session's worker: one `pikuka__teams__tools__team` tool (behind code mode) that starts,
// messages, inspects, stops, accepts and releases native Pi Roam subagents. Native subagents provide the per-worker
// model, their own conversation, the automatic report that wakes an idle lead, and the session's own access checks.
// This plugin adds model allowlist policy, an honest observation-based stall warning, and opt-in git worktrees created
// with the conversation's own execution environment. No worktree is ever auto-merged, checked out or removed with
// local changes or unmerged commits; `accept` only records commit evidence on a branch and never touches the main
// branch.
import { readFileSync } from "node:fs";
import {
	type Context,
	type JsonObject,
	arr,
	bool,
	defineFacet,
	int,
	invalid,
	obj,
	oneOf,
	opt,
	str,
	unknown,
	until,
} from "@earendil-works/pi-roam/v1";
import type { ToolExecutionApi } from "@earendil-works/pi-roam/v1/worker";
import {
	type HarnessLocation,
	type SessionObjects,
	answered,
	defineTool,
	thingTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { TeamToolsKind } from "./contract.ts";
import { isQuotaExhaustion, nextInChain, parseChain, resumeNote, type ChainEntry } from "./fallback.ts";

const SUBAGENTS = "pi__subagents__tools";
const SESSION_CONFIG = "pi__sessions__session__config";
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const MARKER = ".pikuka-teams-worker.json";
const MARKER_KIND = "pikuka.teams.worktree";
const TEMP_PREFIX = "pikuka-teams-";
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;

/** One team configuration read at a call: `models` empty means no allowlist; `fallback` empty means it is off. */
type TeamsConfig = { models: string[]; stallSeconds: number; fallback: ChainEntry[] };

/** Reads the optional team config; invalid JSON or fields fail closed. */
function loadConfig(): TeamsConfig {
	const path = process.env.PIKUKA_TEAMS_CONFIG;
	let file: Record<string, unknown> = {};
	if (path !== undefined && path !== "") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			throw invalid("args", `pikuka.teams: cannot read config ${path}: ${(error as Error).message}`);
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw invalid("args", `pikuka.teams: config ${path} must be a JSON object`);
		}
		file = parsed as Record<string, unknown>;
	}
	const envModels = process.env.PIKUKA_TEAMS_MODEL_ALLOWLIST;
	let models: string[];
	if (envModels !== undefined) {
		models = envModels
			.split(",")
			.map((s) => s.trim())
			.filter((s) => s !== "");
	} else if (file.models === undefined) {
		models = [];
	} else if (Array.isArray(file.models) && file.models.every((m) => typeof m === "string" && m.length > 0)) {
		models = file.models;
	} else {
		throw invalid("args", 'pikuka.teams: "models" in config must be an array of non-empty strings');
	}
	const envStall = process.env.PIKUKA_TEAMS_STALL_SECONDS;
	const rawStall = envStall !== undefined ? Number(envStall) : (file.stallSeconds ?? 120);
	if (typeof rawStall !== "number" || !Number.isFinite(rawStall) || rawStall <= 0 || rawStall > 3600) {
		throw invalid("args", "pikuka.teams: stallSeconds must be a number from 1 to 3600");
	}
	const envChain = process.env.PIKUKA_TEAMS_FALLBACK_CHAIN;
	const rawChain =
		envChain !== undefined
			? envChain.split(",").map((s) => s.trim()).filter((s) => s !== "")
			: file.fallbackChain;
	let fallback: ChainEntry[] = [];
	if (rawChain !== undefined) {
		if (!Array.isArray(rawChain) || !rawChain.every((m) => typeof m === "string" && m.length > 0)) {
			throw invalid("args", 'pikuka.teams: "fallbackChain" in config must be an array of non-empty strings');
		}
		try {
			fallback = parseChain(rawChain as string[]);
		} catch (error) {
			throw invalid("args", `pikuka.teams: ${(error as Error).message}`);
		}
	}
	return { models, stallSeconds: rawStall, fallback };
}

/** Whether `provider/model` is allowed by `models` (exact `provider/model`, exact model id, or `*`). */
function allowed(models: readonly string[], provider: string, model: string): boolean {
	if (models.length === 0) return true;
	return models.some((rule) => rule === "*" || rule === `${provider}/${model}` || rule === model);
}

/** A worker name that is safe as a path segment, map key and git branch part. */
function checkedName(name: string): string {
	if (name.length > 128 || !NAME_PATTERN.test(name)) {
		throw invalid(
			"args",
			"pikuka.teams: worker name must start with a letter or digit, use only letters, digits, '-', '_' or single " +
				"'.' separators, and be at most 128 characters",
		);
	}
	return name;
}

/** One nested tool result's useful error text. */
function failure(result: { diagnostics?: readonly { message?: string; text?: string }[]; structuredOutput?: unknown }): string {
	const text = (result.diagnostics ?? [])
		.map((d) => (typeof d.message === "string" && d.message !== "" ? d.message : d.text ?? ""))
		.filter((s) => s !== "")
		.join("; ");
	if (text !== "") return text;
	if (result.structuredOutput !== undefined) return JSON.stringify(result.structuredOutput);
	return "tool failed";
}

/** Calls a tool in the calling conversation as a nested call. */
async function nested(
	api: ToolExecutionApi,
	context: Context,
	name: string,
	args: JsonObject,
): Promise<JsonObject> {
	const result = await api.executeTool(name, args, context);
	if (result.isError) {
		throw new Error(`${name}: ${failure(result)}`);
	}
	return (result.structuredOutput ?? result.details ?? {}) as JsonObject;
}

/** Native subagents' read/write calls, passed through with the session's own checks. */
function subagents(api: ToolExecutionApi, context: Context) {
	return async (verb: string, args: JsonObject): Promise<JsonObject> => nested(api, context, `${SUBAGENTS}__${verb}`, args);
}

/** The session's config as `pi__sessions__session__config` gives it. */
async function sessionConfig(
	api: ToolExecutionApi,
	context: Context,
): Promise<{ model: { provider: string; model: string; thinking: string } | null; location: HarnessLocation | null }> {
	const raw = await nested(api, context, SESSION_CONFIG, {});
	return raw as unknown as {
		model: { provider: string; model: string; thinking: string } | null;
		location: HarnessLocation | null;
	};
}

type Environment = NonNullable<ToolExecutionApi["env"]>;

/** Runs argv in `env` and collects both output streams; an error result becomes a refusal. */
async function run(
	env: Environment,
	argv: readonly string[],
	context: Context,
): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const result = await env.exec(argv, {
		onOutput: (text, _ctx, info) => {
			if (info.stream === "stderr") stderr += text;
			else stdout += text;
		},
	}, context);
	if (!result.ok) throw new Error(`command failed: ${result.error.message}`);
	const { exitCode } = result.value;
	return { code: exitCode, stdout, stderr };
}

/** Removes a temp folder only when it is empty; returns why it was kept, or undefined after removal. */
async function removeEmptyDir(env: Environment, context: Context, path: string): Promise<string | undefined> {
	try {
		const removed = await run(env, ["rmdir", path], context);
		if (removed.code === 0) return undefined;
		return removed.stderr.trim() || removed.stdout.trim() || `rmdir exited with code ${removed.code}`;
	} catch (error) {
		return (error as Error).message;
	}
}

/** One worktree's ownership record stored beside the worktree in the temp folder made for it. */
type WorktreeMarker = {
	kind: typeof MARKER_KIND;
	version: 1;
	name: string;
	repo: string;
	worktree: string;
	temp: string;
	base: string;
};

function pathBase(path: string): string {
	const parts = path.split(/[\\/]/).filter((part) => part !== "");
	return parts[parts.length - 1] ?? "";
}

function markerMatches(actual: WorktreeMarker | undefined, expected: WorktreeMarker): boolean {
	return (
		actual !== undefined &&
		actual.kind === expected.kind &&
		actual.version === expected.version &&
		actual.name === expected.name &&
		actual.repo === expected.repo &&
		actual.worktree === expected.worktree &&
		actual.temp === expected.temp &&
		actual.base === expected.base
	);
}

/** Reads a validated worker marker beside its worktree; anything unknown or tampered reads as none. */
async function readMarker(
	env: Environment,
	folder: string,
	context: Context,
): Promise<WorktreeMarker | undefined> {
	const parentJoin = await env.joinPath([folder, ".."], context);
	if (!parentJoin.ok) return undefined;
	const parent = parentJoin.value;
	if (!pathBase(parent).startsWith(TEMP_PREFIX)) return undefined;
	const markerJoin = await env.joinPath([parent, MARKER], context);
	if (!markerJoin.ok) return undefined;
	const info = await env.fileInfo(markerJoin.value, context);
	if (!info.ok || info.value.kind !== "file") return undefined;
	const read = await env.readTextFile(markerJoin.value, context);
	if (!read.ok) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(read.value);
	} catch {
		return undefined;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (
		record.kind !== MARKER_KIND ||
		record.version !== 1 ||
		typeof record.name !== "string" ||
		typeof record.repo !== "string" ||
		typeof record.worktree !== "string" ||
		typeof record.temp !== "string" ||
		typeof record.base !== "string" ||
		!/^[0-9a-f]{40,64}$/i.test(record.base)
	)
		return undefined;
	if (record.worktree !== folder || record.temp !== parent) return undefined;
	return {
		kind: MARKER_KIND,
		version: 1,
		name: record.name,
		repo: record.repo,
		worktree: record.worktree,
		temp: record.temp,
		base: record.base,
	};
}

/** Creates a detached git worktree for worker `name` in a fresh temp folder; returns its path and ownership marker. */
async function makeWorktree(
	env: Environment,
	context: Context,
	name: string,
): Promise<{ worktree: string; repo: string; markerData: WorktreeMarker }> {
	const at = await run(env, ["git", "rev-parse", "--show-toplevel"], context);
	if (at.code !== 0 || at.stdout.trim() === "") {
		throw invalid("args", `pikuka.teams: worktree needs a git repository in the current folder: ${at.stderr.trim()}`);
	}
	const repo = at.stdout.trim();
	const head = await run(env, ["git", "-C", repo, "rev-parse", "--verify", "HEAD"], context);
	if (head.code !== 0) {
		throw invalid("args", `pikuka.teams: worktree needs a repository with a commit: ${head.stderr.trim()}`);
	}
	const base = head.stdout.trim();
	if (!/^[0-9a-f]{40,64}$/i.test(base)) {
		throw new Error(`pikuka.teams: git gave an unexpected HEAD id: ${base.slice(0, 80)}`);
	}
	const temp = await env.createTempDir(TEMP_PREFIX, context);
	if (!temp.ok) throw new Error(`pikuka.teams: cannot make a temp folder: ${temp.error.message}`);
	const tempPath = temp.value;
	if (!pathBase(tempPath).startsWith(TEMP_PREFIX)) {
		await env.remove(tempPath, { recursive: false }, context);
		throw new Error(`pikuka.teams: temp folder ${tempPath} does not carry the ${TEMP_PREFIX} prefix`);
	}
	const joined = await env.joinPath([tempPath, name], context);
	if (!joined.ok) {
		await removeEmptyDir(env, context, tempPath);
		throw new Error(`pikuka.teams: cannot build a worktree path: ${joined.error.message}`);
	}
	const worktree = joined.value;
	const markerPathJoin = await env.joinPath([tempPath, MARKER], context);
	if (!markerPathJoin.ok) {
		await removeEmptyDir(env, context, tempPath);
		throw new Error(`pikuka.teams: cannot build the marker path: ${markerPathJoin.error.message}`);
	}
	const existing = await env.exists(worktree, context);
	if (!existing.ok || existing.value) {
		await removeEmptyDir(env, context, tempPath);
		throw new Error(`pikuka.teams: worktree path already exists: ${worktree}`);
	}
	const added = await run(env, ["git", "-C", repo, "worktree", "add", "--detach", worktree, base], context);
	if (added.code !== 0) {
		await removeEmptyDir(env, context, tempPath);
		throw new Error(`pikuka.teams: git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
	}
	const markerData: WorktreeMarker = {
		kind: MARKER_KIND,
		version: 1,
		name,
		repo,
		worktree,
		temp: tempPath,
		base,
	};
	const written = await env.writeFile(markerPathJoin.value, JSON.stringify(markerData), context);
	if (!written.ok) {
		let cleanup = "";
		try {
			const removed = await run(env, ["git", "-C", repo, "worktree", "remove", worktree], context);
			if (removed.code === 0) {
				const kept = await removeEmptyDir(env, context, tempPath);
				if (kept !== undefined) cleanup = `; empty temp folder kept at ${tempPath}: ${kept}`;
			} else {
				cleanup = `; the fresh worktree remains at ${worktree}: ${removed.stderr.trim() || removed.stdout.trim()}`;
			}
		} catch (error) {
			cleanup = `; the fresh worktree remains at ${worktree}: ${(error as Error).message}`;
		}
		throw new Error(`pikuka.teams: cannot write the worktree marker: ${written.error.message}${cleanup}`);
	}
	return { worktree, repo, markerData };
}

/** Working-state observation for the stall warning (best effort; reset by a process restart). */
const observations = new Map<string, { state: string; since: number }>();

/** What this worker process started for each name (best effort; the worktree marker is the durable record). */
const startedInfo = new Map<
	string,
	{
		model?: { provider: string; model: string; thinking: string };
		location?: { machine: string; folder: string };
		worktree?: string;
	}
>();

/** The last quota fallback this process performed per worker; `at` gates a repeat before the resume is seen to start. */
const lastFallback = new Map<string, { to: ChainEntry; at: number }>();

/** Records observation of `state`; `activity` marks a new start or send and resets the observation clock. */
function observe(name: string, state: string, activity = false): { state: string; since: number } {
	const prior = observations.get(name);
	if (prior !== undefined && prior.state === state && !activity) return prior;
	const next = { state, since: Date.now() };
	observations.set(name, next);
	return next;
}

/** Finds the team worktree of `name` among the current repository's worktrees via its validated marker. */
async function findWorktree(
	env: Environment,
	context: Context,
	name: string,
): Promise<{ folder: string; repo: string; marker: WorktreeMarker } | undefined> {
	const at = await run(env, ["git", "rev-parse", "--show-toplevel"], context);
	if (at.code !== 0 || at.stdout.trim() === "") return undefined;
	const repo = at.stdout.trim();
	const listed = await run(env, ["git", "-C", repo, "worktree", "list", "--porcelain"], context);
	if (listed.code !== 0) return undefined;
	for (const line of listed.stdout.split("\n")) {
		if (!line.startsWith("worktree ")) continue;
		const folder = line.slice("worktree ".length).trim();
		if (folder === "" || folder === repo) continue;
		const info = await env.fileInfo(folder, context);
		if (!info.ok || info.value.kind !== "directory") continue;
		const marker = await readMarker(env, folder, context);
		if (marker !== undefined && marker.name === name && marker.worktree === folder && marker.repo === repo) {
			return { folder, repo, marker };
		}
	}
	return undefined;
}

/** Result of trying to remove an owned worktree without losing work or unknown files. */
type Removal = { removed: boolean; worktree: string; reason?: string };

/** Removes an owned team worktree only when it is clean, unmodified, and any commits are preserved by a ref. */
async function removeWorktreeIfSafe(
	env: Environment,
	context: Context,
	found: { folder: string; repo: string; marker: WorktreeMarker },
): Promise<Removal> {
	const { folder, repo, marker } = found;
	const again = await readMarker(env, folder, context);
	if (!markerMatches(again, marker)) {
		return { removed: false, worktree: folder, reason: "worktree ownership marker changed; nothing removed" };
	}
	const status = await run(
		env,
		["git", "-C", folder, "status", "--porcelain", "--untracked-files=all", "--ignored"],
		context,
	);
	if (status.code !== 0) {
		throw new Error(`pikuka.teams: cannot check worktree status: ${status.stderr.trim() || status.stdout.trim()}`);
	}
	if (status.stdout.trim() !== "") {
		return {
			removed: false,
			worktree: folder,
			reason: "worktree has uncommitted, untracked, or ignored files; nothing removed",
		};
	}
	const head = await run(env, ["git", "-C", folder, "rev-parse", "HEAD"], context);
	if (head.code !== 0) {
		throw new Error(`pikuka.teams: cannot read worktree HEAD: ${head.stderr.trim() || head.stdout.trim()}`);
	}
	const headSha = head.stdout.trim();
	if (headSha !== marker.base) {
		const refs = await run(
			env,
			["git", "-C", repo, "for-each-ref", "--contains", headSha, "--format=%(refname)", "refs/heads", "refs/tags"],
			context,
		);
		if (refs.code !== 0) {
			throw new Error(
				`pikuka.teams: cannot check whether commit ${headSha} is preserved: ${refs.stderr.trim() || refs.stdout.trim()}`,
			);
		}
		if (refs.stdout.trim() === "") {
			return {
				removed: false,
				worktree: folder,
				reason:
					`worktree HEAD ${headSha.slice(0, 12)} has commits not at base ${marker.base.slice(0, 12)} and no ` +
					"branch or tag preserves them; nothing removed (run accept first)",
			};
		}
	}
	const removed = await run(env, ["git", "-C", repo, "worktree", "remove", folder], context);
	if (removed.code !== 0) {
		throw new Error(`pikuka.teams: git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim()}`);
	}
	let note: string | undefined;
	const markerJoin = await env.joinPath([marker.temp, MARKER], context);
	if (!markerJoin.ok) {
		note = `worktree removed, but the marker path could not be built: ${markerJoin.error.message}`;
	} else {
		const markerRemoved = await env.remove(markerJoin.value, { force: false }, context);
		if (!markerRemoved.ok) {
			note = `worktree removed, but the marker ${markerJoin.value} could not be removed: ${markerRemoved.error.message}`;
		} else {
			const kept = await removeEmptyDir(env, context, marker.temp);
			if (kept !== undefined) note = `worktree and marker removed, but temp folder ${marker.temp} was kept: ${kept}`;
		}
	}
	return { removed: true, worktree: folder, ...(note === undefined ? {} : { reason: note }) };
}

/** A parsed model choice for a worker, if any. */
function modelChoice(args: {
	provider?: string;
	model?: string;
	thinking?: string;
}): { provider: string; model: string; thinking: string } | undefined {
	const { model, thinking } = args;
	let provider = args.provider;
	if (model === undefined) {
		if (provider !== undefined || thinking !== undefined) {
			throw invalid("args", "pikuka.teams: give `model` (with `provider`) when you give `provider` or `thinking`");
		}
		return undefined;
	}
	if (provider === undefined && model.includes("/")) {
		const cut = model.indexOf("/");
		provider = model.slice(0, cut);
		const id = model.slice(cut + 1);
		if (provider === "" || id === "") throw invalid("args", "pikuka.teams: `model` is provider/model");
		return { provider, model: id, thinking: thinking ?? "off" };
	}
	if (provider === undefined || provider === "") {
		throw invalid("args", "pikuka.teams: give `provider` with `model`, or write `model` as provider/model");
	}
	return { provider, model, thinking: thinking ?? "off" };
}

/** Ensures a branch points at worker HEAD without checking it out or touching any existing branch. */
async function branchForHead(
	env: Environment,
	context: Context,
	repo: string,
	name: string,
	head: string,
): Promise<{ branch: string; created: boolean }> {
	for (const branch of [`pikuka/${name}-${head.slice(0, 12)}`, `pikuka/${name}-${head}`]) {
		const existing = await run(env, ["git", "-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], context);
		if (existing.code === 0) {
			if (existing.stdout.trim() === head) return { branch, created: false };
			continue;
		}
		if (existing.code !== 1) {
			throw new Error(`pikuka.teams: cannot check branch ${branch}: ${existing.stderr.trim() || existing.stdout.trim()}`);
		}
		const made = await run(env, ["git", "-C", repo, "branch", branch, head], context);
		if (made.code !== 0) {
			throw new Error(`pikuka.teams: cannot create branch ${branch}: ${made.stderr.trim() || made.stdout.trim()}`);
		}
		return { branch, created: true };
	}
	throw new Error(`pikuka.teams: cannot make a unique branch for commit ${head}`);
}

/** The tool's answer schema (open: fields differ by action). */
const TeamOutput = obj(
	{
		action: str(),
		started: opt(bool()),
		name: opt(str()),
		conversation: opt(str()),
		tools: opt(unknown()),
		note: opt(str()),
		sent: opt(bool()),
		stopped: opt(bool()),
		state: opt(str()),
		observedSeconds: opt(int({ min: 0 })),
		stallSeconds: opt(int({ min: 1 })),
		stallWarning: opt(bool()),
		text: opt(str()),
		result: opt(unknown()),
		model: opt(unknown()),
		location: opt(unknown()),
		archived: opt(bool()),
		worktree: opt(str()),
		released: opt(bool()),
		kept: opt(bool()),
		reason: opt(str()),
		accepted: opt(bool()),
		branch: opt(str()),
		head: opt(str()),
		base: opt(str()),
		commits: opt(arr(str())),
		integration: opt(str()),
		agents: opt(arr(obj({}, { open: true }))),
	},
	{ open: true },
);

const TeamArgs = obj({
	action: oneOf("start", "send", "list", "status", "stop", "release", "accept", "fallback"),
	name: opt(str({ min: 1, max: 200 })),
	task: opt(str({ min: 1 })),
	message: opt(str({ min: 1 })),
	provider: opt(str({ min: 1, max: 200 })),
	model: opt(str({ min: 1, max: 200 })),
	thinking: opt(oneOf(...THINKING)),
	worktree: opt(bool()),
	confirm: opt(str({ min: 1, max: 200 })),
});

/** The `team` tool (`pikuka__teams__tools__team`), acting through native subagent tools. */
function teamTool(objects: SessionObjects) {
	return defineTool({
		name: "team",
		description:
			"Team Orchestrator: start a directed worker and let its result return to you automatically (no polling).\n" +
			'actions: start { name, task, provider?, model?, thinking?, worktree? } | send { name, message } | ' +
			"list | status { name } | stop { name } | accept { name } | release { name, confirm: name } | " +
			"fallback { name }.\n" +
			"`model` is `provider/model` or a model id with `provider`; `thinking` defaults to off. " +
			"`worktree: true` runs the worker in its own detached git worktree on the same machine; fail-closed if " +
			"it cannot be created. `status` reports `stallWarning` only when this process has observed state working " +
			"longer than stallSeconds; it is a warning, not proof of a stall. `accept` records finished worker result " +
			"and preserves committed work on a branch without merging, checking out, or deleting; it is agent-recorded " +
			"evidence, not human approval. `release` removes a clean team worktree only when `confirm` equals the " +
			"worker name, the worker is not working, and no unpreserved commits or extra files would be lost. " +
			"`fallback` resumes a FAILED worker on the next model of the configured chain, only when its failure " +
			"text is a verified provider quota/usage-limit exhaustion (never on a stop, a non-quota error, or an " +
			"in-flight run); the chain is opt-in config, every model it moves to is checked against the allowlist, " +
			"and one resume is sent per verified failure.",
		scope: "main",
		parameters: TeamArgs,
		structuredOutputSchema: TeamOutput,
		execute: async (args, api, context) => {
			const cfg = loadConfig();
			const sub = subagents(api, context);
			switch (args.action) {
				case "start": {
					if (args.name === undefined || args.task === undefined) {
						throw invalid("args", "pikuka.teams: start needs `name` and `task`");
					}
					const name = checkedName(args.name);
					const choice = modelChoice(args);
					if (choice !== undefined && !allowed(cfg.models, choice.provider, choice.model)) {
						throw invalid(
							"args",
							`pikuka.teams: model ${choice.provider}/${choice.model} is not allowed by the allowlist (${cfg.models.join(", ")})`,
						);
					}
					const env = api.env;
					let where: { folder: string; machine: string } | undefined;
					let worktreePath: string | undefined;
					let made: { worktree: string; repo: string; markerData: WorktreeMarker } | undefined;
					if (args.worktree === true) {
						if (env === undefined) {
							throw invalid("args", "pikuka.teams: worktree needs a folder location (this conversation works nowhere)");
						}
						const settings = await sessionConfig(api, context);
						if (settings.location === null) {
							throw invalid("args", "pikuka.teams: worktree needs a folder location for this session");
						}
						made = await makeWorktree(env, context, name);
						worktreePath = made.worktree;
						where = { folder: made.worktree, machine: settings.location.machine };
					}
					let spawned: JsonObject;
					try {
						spawned = await sub("spawn", {
							name,
							task: args.task,
							...(choice === undefined ? {} : { model: choice }),
							...(where === undefined ? {} : { location: where }),
						});
					} catch (error) {
						let cleanup = "";
						if (made !== undefined && env !== undefined) {
							try {
								const removal = await removeWorktreeIfSafe(env, context, {
									folder: made.worktree,
									repo: made.repo,
									marker: made.markerData,
								});
								cleanup = removal.removed
									? " The new worktree was cleaned up."
									: ` Worktree kept at ${made.worktree}: ${removal.reason ?? "cleanup refused"}.`;
							} catch (cleanupError) {
								cleanup = ` Worktree kept at ${made.worktree}: ${(cleanupError as Error).message}.`;
							}
						}
						throw new Error(`${(error as Error).message}${cleanup}`);
					}
					observe(name, "working", true);
					startedInfo.set(name, {
						...(choice === undefined ? {} : { model: choice }),
						...(where === undefined ? {} : { location: where }),
						...(worktreePath === undefined ? {} : { worktree: worktreePath }),
					});
					return answered({
						action: "start",
						started: true,
						name: (spawned.name as string | undefined) ?? name,
						conversation: spawned.conversation as string | undefined,
						tools: spawned.tools as string[] | undefined,
						...(choice === undefined ? {} : { model: choice }),
						...(worktreePath === undefined ? {} : { worktree: worktreePath }),
						...(typeof spawned.note === "string" ? { note: spawned.note } : {}),
					});
				}
				case "send": {
					if (args.name === undefined || args.message === undefined) {
						throw invalid("args", "pikuka.teams: send needs `name` and `message`");
					}
					const name = checkedName(args.name);
					await sub("send", { to: name, message: args.message });
					observe(name, "working", true);
					return answered({ action: "send", name, sent: true });
				}
				case "list": {
					const listed = await sub("list", {});
					return answered({
						action: "list",
						agents: (listed.agents as JsonObject[] | undefined) ?? [],
						...(Array.isArray(listed.tools) ? { tools: listed.tools } : {}),
					});
				}
				case "status": {
					if (args.name === undefined) throw invalid("args", "pikuka.teams: status needs `name`");
					const name = checkedName(args.name);
					const listed = await sub("list", { archived: true });
					const agents = (listed.agents as JsonObject[] | undefined) ?? [];
					const row = agents.find((a) => a.name === name) as
						| { state?: string; conversation?: string; model?: unknown; location?: unknown; archived?: boolean }
						| undefined;
					if (row === undefined) {
						throw invalid("args", `pikuka.teams: no worker is named ${name} (see list)`);
					}
					const answer = (await sub("answer", { name })) as {
						state?: string;
						text?: string;
						result?: unknown;
					};
					const state = answer.state ?? row.state ?? "unknown";
					const now = Date.now();
					const seen = observe(name, state, false);
					const elapsedMs = Math.max(0, now - seen.since);
					const observedSeconds = Math.floor(elapsedMs / 1000);
					const stallWarning = state === "working" && elapsedMs > cfg.stallSeconds * 1000;
					const stallNote = stallWarning
						? `state working observed for ${observedSeconds}s since the last start, send, or state change seen ` +
							"by this process; the subagent API has no internal progress signal, so this is a warning only, " +
							"not proof that the worker is stuck"
						: undefined;
					const known = startedInfo.get(name);
					let worktree = known?.worktree;
					if (worktree === undefined && api.env !== undefined) {
						worktree = (await findWorktree(api.env, context, name))?.folder;
					}
					const model = row.model ?? known?.model ?? null;
					const location = row.location ?? known?.location ?? null;
					return answered({
						action: "status",
						name,
						state,
						observedSeconds,
						stallSeconds: cfg.stallSeconds,
						stallWarning,
						...(stallNote === undefined ? {} : { note: stallNote }),
						...(typeof row.conversation === "string" ? { conversation: row.conversation } : {}),
						...(answer.text === undefined ? {} : { text: answer.text }),
						...(answer.result === undefined ? {} : { result: answer.result }),
						model,
						location,
						...(row.archived === undefined ? {} : { archived: row.archived }),
						...(worktree === undefined ? {} : { worktree }),
					});
				}
				case "stop": {
					if (args.name === undefined) throw invalid("args", "pikuka.teams: stop needs `name`");
					const name = checkedName(args.name);
					await sub("stop", { name });
					observe(name, "stopped", true);
					return answered({ action: "stop", name, stopped: true });
				}
				case "release": {
					if (args.name === undefined) throw invalid("args", "pikuka.teams: release needs `name`");
					const name = checkedName(args.name);
					if (args.confirm !== name) {
						throw invalid("args", "pikuka.teams: release needs `confirm` equal to the worker name");
					}
					const env = api.env;
					if (env === undefined) {
						throw invalid("args", "pikuka.teams: release needs a folder location");
					}
					const answer = (await sub("answer", { name })) as { state?: string };
					if (answer.state === "working") {
						throw invalid("args", "pikuka.teams: worker is working; stop it first before releasing its worktree");
					}
					const found = await findWorktree(env, context, name);
					if (found === undefined) {
						return answered({
							action: "release",
							name,
							released: false,
							kept: true,
							reason: "no team worktree for this worker in the current repository; nothing removed",
						});
					}
					const removal = await removeWorktreeIfSafe(env, context, found);
					if (!removal.removed) {
						return answered({
							action: "release",
							name,
							released: false,
							kept: true,
							worktree: removal.worktree,
							reason: removal.reason ?? "worktree was kept; nothing removed",
						});
					}
					return answered({
						action: "release",
						name,
						released: true,
						kept: false,
						worktree: removal.worktree,
						...(removal.reason === undefined ? {} : { reason: removal.reason }),
					});
				}
				case "accept": {
					if (args.name === undefined) throw invalid("args", "pikuka.teams: accept needs `name`");
					const name = checkedName(args.name);
					const answer = (await sub("answer", { name })) as {
						state?: string;
						text?: string;
						result?: unknown;
					};
					const state = answer.state ?? "unknown";
					if (state !== "idle") {
						throw invalid(
							"args",
							`pikuka.teams: accept needs a finished worker (state idle); ${name} is ${state}`,
						);
					}
					const report = {
						...(answer.text === undefined ? {} : { text: answer.text }),
						...(answer.result === undefined ? {} : { result: answer.result }),
					};
					const evidenceNote =
						"Accepted as agent-recorded evidence, not human approval; no branch was checked out, merged, or deleted.";
					const env = api.env;
					if (env === undefined) {
						return answered({
							action: "accept",
							name,
							accepted: true,
							state,
							...report,
							note: evidenceNote,
							integration:
								"No folder location is available, so no worktree was inspected. The result is its report only; " +
								"nothing was merged or changed.",
						});
					}
					const found = await findWorktree(env, context, name);
					if (found === undefined) {
						const known = startedInfo.get(name)?.worktree;
						if (known !== undefined) {
							throw invalid(
								"args",
								`pikuka.teams: team worktree ${known} is not in the current repository; run accept from that repository`,
							);
						}
						return answered({
							action: "accept",
							name,
							accepted: true,
							state,
							...report,
							note: evidenceNote,
							integration:
								"No team worktree was found in the current repository; the result is its report text/result " +
								"only. If the worker used a worktree, run accept from that repository. Nothing was merged or changed.",
						});
					}
					const { folder, repo, marker } = found;
					const status = await run(env, ["git", "-C", folder, "status", "--porcelain", "--untracked-files=all"], context);
					if (status.code !== 0) {
						throw new Error(
							`pikuka.teams: cannot check worktree status: ${status.stderr.trim() || status.stdout.trim()}`,
						);
					}
					if (status.stdout.trim() !== "") {
						return answered({
							action: "accept",
							name,
							accepted: false,
							state,
							worktree: folder,
							...report,
							note: evidenceNote,
							reason: "worktree has uncommitted changes or untracked files; commit them before accept (nothing changed)",
						});
					}
					const headResult = await run(env, ["git", "-C", folder, "rev-parse", "HEAD"], context);
					if (headResult.code !== 0) {
						throw new Error(
							`pikuka.teams: cannot read worktree HEAD: ${headResult.stderr.trim() || headResult.stdout.trim()}`,
						);
					}
					const head = headResult.stdout.trim();
					if (head === marker.base) {
						return answered({
							action: "accept",
							name,
							accepted: true,
							state,
							worktree: folder,
							base: marker.base,
							head,
							commits: [],
							...report,
							note: evidenceNote,
							integration:
								`Worktree is clean at its recorded base ${marker.base.slice(0, 12)}; there are no worker commits ` +
								"to preserve. Nothing was merged or deleted.",
						});
					}
					const log = await run(
						env,
						["git", "-C", folder, "log", "--reverse", "--format=%H%x09%s", `${marker.base}..${head}`],
						context,
					);
					if (log.code !== 0) {
						throw new Error(`pikuka.teams: cannot list worker commits: ${log.stderr.trim() || log.stdout.trim()}`);
					}
					const commits = log.stdout
						.split("\n")
						.map((line) => line.trim())
						.filter((line) => line !== "")
						.slice(0, 50);
					const { branch } = await branchForHead(env, context, repo, name, head);
					return answered({
						action: "accept",
						name,
						accepted: true,
						state,
						worktree: folder,
						base: marker.base,
						head,
						branch,
						commits,
						...report,
						note: evidenceNote,
						integration:
							`Worker commits are preserved on branch ${branch}; the worktree was kept and no checked-out branch ` +
							`was changed. To integrate, choose explicitly: git merge ${branch} or git cherry-pick <sha>.`,
					});
				}
				case "fallback": {
					if (args.name === undefined) throw invalid("args", "pikuka.teams: fallback needs `name`");
					const name = checkedName(args.name);
					const chain = cfg.fallback;
					if (chain.length === 0) {
						throw invalid(
							"args",
							"pikuka.teams: no fallback chain is configured (fallbackChain or PIKUKA_TEAMS_FALLBACK_CHAIN); " +
								"the fallback is opt-in",
						);
					}
					// Both reads are the subagents plugin's own answers: the row carries the live model and the newest
					// entry's time, `answer` the run's end and its failure text.
					// The agent thing's own list carries each worker's live model and its newest entry's time
					// (`lastActivityAt`): what the progress gate below reads.
					const rows = (await until(objects.agent.subagents, () => true, context)).rows;
					const row = rows.find((a) => a.name === name);
					if (row === undefined) {
						throw invalid("args", `pikuka.teams: no worker is named ${name} (see list)`);
					}
					const answer = (await sub("answer", { name })) as { state?: string; text?: string };
					const state = answer.state ?? (row.run.kind === "busy" ? "working" : row.run.kind);
					if (state === "working") {
						throw invalid(
							"args",
							`pikuka.teams: ${name} is working; its run is still in flight and its outcome uncertain, ` +
								"so nothing is switched — call fallback only after a run ends",
						);
					}
					if (state === "stopped") {
						throw invalid(
							"args",
							`pikuka.teams: ${name} was stopped (a person's stop); fallback never overrides a stop`,
						);
					}
					if (state !== "failed") {
						throw invalid("args", `pikuka.teams: ${name} is ${state}; nothing failed to fall back from`);
					}
					const prior = lastFallback.get(name);
					if (prior !== undefined && row.lastActivityAt <= prior.at) {
						throw invalid(
							"args",
							`pikuka.teams: a fallback to ${prior.to.provider}/${prior.to.model} was already sent to ${name} ` +
								"and its resume has not been seen to start (no newer conversation activity), so this failure " +
								"may be the old one; wait until the worker runs or finishes, then call fallback again",
						);
					}
					if (!isQuotaExhaustion(answer.text)) {
						throw invalid(
							"args",
							`pikuka.teams: ${name}'s failure is not a verified quota/usage-limit exhaustion ` +
								`(${JSON.stringify(answer.text ?? "")}); nothing switched`,
						);
					}
					const current = row.model ?? startedInfo.get(name)?.model ?? undefined;
					const step = nextInChain(chain, current);
					if (step === undefined) {
						throw invalid(
							"args",
							current === undefined
								? `pikuka.teams: ${name} has no own model, so it has no place in the fallback chain`
								: `pikuka.teams: ${name}'s model ${current.provider}/${current.model} is the chain's last entry ` +
										"(or not in it); the chain is exhausted or does not cover this worker — resume it by hand",
						);
					}
					if (!allowed(cfg.models, step.next.provider, step.next.model)) {
						throw invalid(
							"args",
							`pikuka.teams: the next fallback model ${step.next.provider}/${step.next.model} is not allowed by ` +
								`the allowlist (${cfg.models.join(", ")}); add it there first, or resume by hand`,
						);
					}
					const to = { provider: step.next.provider, model: step.next.model, thinking: current?.thinking ?? "off" };
					await sub("update", { name, model: to });
					// The update commits before this send is queued, and the run ended, so the resumed run reads the new
					// model (the pick/send race the docs name applies only to a request already in flight).
					await sub("send", { to: name, message: resumeNote(to) });
					lastFallback.set(name, { to, at: Date.now() });
					observe(name, "working", true);
					return answered({
						action: "fallback",
						name,
						resumed: true,
						fromModel: current,
						model: to,
						attemptsLeft: chain.length - 1 - (step.index + 1),
						note:
							`Verified quota/usage-limit failure; switched ${current!.provider}/${current!.model} -> ` +
							`${to.provider}/${to.model} and sent one resume. The report of the resumed run arrives as usual; ` +
								"if it fails on quota again, call fallback once more.",
					});
				}
			}
		},
	});
}

export default defineFacet((_host, self) => {
	thingTools(self, TeamToolsKind, {
		description: "Team Orchestrator: directed workers with their own model, automatic result return, and optional worktrees.",
		tools: (objects) => [teamTool(objects)],
	});
});
