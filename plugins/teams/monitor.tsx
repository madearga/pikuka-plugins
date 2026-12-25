// The Pikuka Monitor (`MonitorPane`, a side entry of a session's area): the session's lead and its Teams
// workers live, read-only. All of it is the session's agent thing's own lists (`pi.sessions.agent`), read on
// the server through `useSessionAgent`: following them never wakes the session's worker, and the page holds
// them live (no polling). A worker's state is its reported run (`RunState`) — "finished" says the run ended,
// never that the task succeeded. Opening a worker uses the host's own opener (the subagents' tab), so this
// view adds no control of its own and mutates nothing.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { type ConversationInfo, ROOT_MAIN, type SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { ErrorLine, GroupIcon, MonitoringIcon, NotAvailable, useMessages } from "@earendil-works/pi-roam/v1/web";
import { TimeAgo, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { type OpenConversation, useOpenConversation, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo } from "react";
import { messages } from "./messages.ts";
import { byWork, folderName, stateOf, WORKTREE_PREFIX, type State } from "./monitor-state.ts";
import styles from "./monitor.module.css";

/** What the monitor reads of the session's agent thing: its conversations (the lead's row), which one is main,
 * and its subagents (the Teams workers). */
const MONITOR_READ = ["conversations", "main", "subagents"] as const;

/** The monitor for `session`: the lead and its workers, or why it shows neither. */
export function MonitorView({ session }: { readonly session: SessionId }) {
	const hold = useSessionAgent(session, MONITOR_READ);
	const { t } = useMessages(messages);
	switch (hold.kind) {
		case "loading":
			return (
				<div aria-busy="true" className={styles.empty} data-pikuka-monitor="loading">
					{t("loading")}
				</div>
			);
		case "unavailable":
			return (
				<div data-pikuka-monitor="unavailable">
					<NotAvailable />
				</div>
			);
		case "failed":
			return (
				<div data-pikuka-monitor="failed">
					<ErrorLine text={hold.error} />
				</div>
			);
		case "ready":
			return <Monitored session={session} held={hold.held.data} />;
	}
}

/** One agent thing hold's lists, as the monitor reads them (`Monitored`). */
interface MonitoredData {
	readonly conversations: { readonly rows: readonly ConversationInfo[] };
	readonly main: string | null;
	readonly subagents: { readonly rows: readonly SubagentRow[] };
}

/** The monitor over the agent thing's lists (see `MonitorView`). */
function Monitored({ session, held }: { readonly session: SessionId; readonly held: MonitoredData }) {
	const { t } = useMessages(messages);
	const open = useOpenConversation();
	const models = useSessionModels(session, "own");
	const { conversations, main, subagents } = held;
	const workers = useMemo(() => byWork(subagents.rows), [subagents]);
	const lead = conversations.rows.find((row) => row.conversation === (main ?? ROOT_MAIN));
	const modelName = useModelNames(models.kind === "ready" ? models.rows : undefined);
	return (
		<div className={styles.monitor} data-pikuka-monitor="">
			<section aria-label={t("leadTitle")} className={styles.section}>
				<h2 className={styles.sectionTitle}>
					<GroupIcon />
					{t("leadTitle")}
				</h2>
				{lead === undefined ? (
					<p className={styles.empty}>{t("loading")}</p>
				) : (
					<article className={styles.card} data-pikuka-lead="">
						<header className={styles.cardHead}>
							<span className={styles.name}>{lead.name}</span>
							<StateWord row={lead} />
						</header>
						<p className={styles.meta}>{lead.model === null ? "—" : modelName(lead.model)}</p>
					</article>
				)}
			</section>
			<section aria-label={t("workersTitle")} className={styles.section}>
				<h2 className={styles.sectionTitle}>
					<MonitoringIcon />
					{t("workersTitle")}
					<span className={styles.count}>{t("workerCount", workers.length)}</span>
				</h2>
				{workers.length === 0 ? (
					<p className={styles.empty} data-pikuka-empty="">
						{t("noWorkers")}
					</p>
				) : (
					<ul className={styles.workers}>
						{workers.map((row) => (
							<WorkerCard key={row.conversation} modelName={modelName} open={open} row={row} />
						))}
					</ul>
				)}
			</section>
		</div>
	);
}

/** A model's display name over the session's offered models, else its id. */
function useModelNames(models: readonly ProviderRows[] | undefined): (choice: ModelChoice) => string {
	return useMemo(
		() => (choice: ModelChoice) =>
			models
				?.find((row) => row.provider === choice.provider)
				?.models.find((offered) => offered.model === choice.model)?.name ?? choice.model,
		[models],
	);
}

/** One worker's card: its state by its run, its model, where it works, and the host's own way in. */
function WorkerCard({
	row,
	modelName,
	open,
}: {
	readonly row: SubagentRow;
	readonly modelName: (choice: ModelChoice) => string;
	readonly open: OpenConversation | undefined;
}) {
	const { t } = useMessages(messages);
	const state = stateOf(row);
	const run = row.run;
	const busy = run.kind === "busy";
	const work = busy ? run.work : undefined;
	const step =
		work === undefined
			? undefined
			: (work.step?.kind === "thinking"
					? t("stepThinking")
					: work.step?.kind === "tools"
						? t("stepTools", work.step.names)
						: work.step?.kind === "compacting"
							? t("stepCompacting")
							: t("stepWorking"));
	const folder = row.location?.folder;
	const worktree = folder?.includes(WORKTREE_PREFIX) ?? false;
	return (
		<li className={styles.card} data-pikuka-state={state} data-pikuka-worker={row.name}>
			<header className={styles.cardHead}>
				<span className={styles.name}>{row.name}</span>
				<StateWord row={row} />
			</header>
			<p className={styles.meta}>
				{row.model === null ? "—" : modelName(row.model)}
				{step === undefined ? null : <span className={styles.detail}> · {step}</span>}
				{work === undefined ? null : <span className={styles.detail}> · {t("rounds", work.rounds)}</span>}
			</p>
			<p className={styles.meta}>
				<TimeAgo at={row.lastActivityAt} />
				{folder === undefined ? null : (
					<span className={styles.place} data-pikuka-worktree={worktree || undefined}>
						{" · "}
						{t(worktree ? "worktree" : "folder")}: {folderName(folder)}
					</span>
				)}
			</p>
			{state === "failed" && run.kind === "failed" ? (
				<p className={styles.failed}>{t("failedBy", run.reason)}</p>
			) : null}
			{state === "stopped" ? <p className={styles.detail}>{t("stoppedNote")}</p> : null}
			{state === "finished" ? <p className={styles.detail}>{t("finishedNote")}</p> : null}
			{open === undefined ? null : (
				<button className={styles.open} onClick={() => open(row.conversation)} type="button">
					{t("open", row.name)}
				</button>
			)}
		</li>
	);
}

/** The monitor's state words, per state (see `State`). */
const STATE_WORDS = {
	starting: "stateStarting",
	working: "stateWorking",
	finished: "stateFinished",
	failed: "stateFailed",
	stopped: "stateStopped",
} as const;

/** A conversation's state word (see `State`), with the working mark while it runs. */
function StateWord({ row }: { readonly row: ConversationInfo }) {
	const { t } = useMessages(messages);
	const state: State = stateOf(row);
	const word = t(STATE_WORDS[state]);
	return (
		<span className={styles.stateWord} data-pikuka-state={state}>
			{state === "working" ? <WorkingMark working /> : null}
			{word}
		</span>
	);
}
