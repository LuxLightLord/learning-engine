/**
 * Background job queue (plan C6, D19): one job at a time, each a fresh headless pi session from
 * Agent/ExtractorDocument.md or Agent/ExtractorGraph.md. Queue state is in memory and PAUSED on every
 * Engine start; the user presses Start. Usage-limit errors put the job back and pause the queue.
 */
import os from "node:os";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createSessionForAgent } from "../agentSession.ts";
import { config } from "../config.ts";
import { graphListing } from "../graph/tools.ts";
import { type DocumentRow, getDocument, getSubjectById, q, type Subject } from "../graph/store.ts";
import { supabase } from "../supabase.ts";
import { loadAgent } from "../vault/agents.ts";
import { renderNotes } from "../vault/knowledge.ts";
import { notifyQueueChanged, onQueueChanged, takeFinished } from "./signals.ts";
import { getImport, type ImportRow, type Job, updateJob } from "./store.ts";

const HOST = os.hostname();
const JOB_SESSIONS_DIR = path.join(config.sessionsDir, "jobs");
const LIMIT_RE = /usage.?limit|rate.?limit|limit reached|too many requests|(?<![0-9])429(?![0-9])|quota|exceeded your/i;

export interface JobsState {
	running: number;
	queued: number;
	failed: number;
	paused: boolean;
	current?: { id: string; title: string; import_id: string; started_at: string | null };
}

export interface JobListEntry {
	id: string;
	kind: "document" | "graph";
	title: string;
	status: Job["status"];
	error: string | null;
	attempts: number;
	started_at: string | null;
	finished_at: string | null;
}

export interface JobsOverview {
	state: JobsState;
	import?: { id: string; subject: string; status: ImportRow["status"]; report: string | null; created_at: string; finished_at: string | null };
	jobs: JobListEntry[];
}

type Listener = {
	state: (s: JobsState) => void;
	toast: (text: string, level: "info" | "warning" | "error") => void;
	report: (subject: string, report: string) => void;
};

type JobWithDoc = Job & { documents: { title: string } | null };

function jobTitle(j: JobWithDoc): string {
	if (j.kind === "graph") return "Grafpass";
	return `${j.documents?.title ?? "?"}${j.page_from ? ` (s. ${j.page_from}–${j.page_to})` : ""}`;
}

class JobRunner {
	private paused = true;
	private current: JobWithDoc | undefined;
	private session: AgentSession | undefined;
	private ticking = false;
	private listeners = new Set<Listener>();

	subscribe(l: Listener): () => void {
		this.listeners.add(l);
		return () => this.listeners.delete(l);
	}

	private toast(text: string, level: "info" | "warning" | "error"): void {
		for (const l of this.listeners) l.toast(text, level);
	}

	/** On Engine start: jobs left running by this host go back to queued. The queue stays paused. */
	async init(): Promise<void> {
		onQueueChanged(() => {
			void this.broadcast();
			void this.tick();
		});
		const { error } = await supabase.from("jobs").update({ status: "queued", started_at: null }).eq("status", "running").eq("host", HOST);
		if (error) console.error(`[jobs] reset of running jobs failed: ${error.message}`);
		await this.broadcast();
	}

	start(): void {
		this.paused = false;
		void this.broadcast();
		void this.tick();
	}

	/** No new job starts; a running job finishes normally. */
	pause(): void {
		this.paused = true;
		void this.broadcast();
	}

	/** failed → queued. If the import already finished, its graph pass is queued again too. */
	async retry(jobId: string): Promise<void> {
		const job = await q<Job>(supabase.from("jobs").select("*").eq("id", jobId).single(), "jobs");
		if (job.status !== "failed") throw new Error("Only failed jobs can be retried.");
		await updateJob(jobId, { status: "queued", error: null });
		const imp = await getImport(job.import_id);
		if (job.kind === "document" && (imp.status === "done" || imp.status === "failed")) {
			await q(supabase.from("jobs").update({ status: "queued", error: null }).eq("import_id", imp.id).eq("kind", "graph"), "jobs");
			await q(supabase.from("imports").update({ status: "running", finished_at: null }).eq("id", imp.id), "imports");
		}
		notifyQueueChanged();
	}

	async state(): Promise<JobsState> {
		const { data: imps } = await supabase.from("imports").select("id, status, created_at").order("created_at", { ascending: false });
		const active = (imps ?? []).filter((i, idx) => idx === 0 || i.status === "queued" || i.status === "running").map((i) => i.id);
		let jobs: { status: string }[] = [];
		if (active.length) {
			const { data } = await supabase.from("jobs").select("status").in("import_id", active);
			jobs = data ?? [];
		}
		const count = (s: string) => jobs.filter((j) => j.status === s).length;
		return {
			running: this.current ? 1 : 0,
			queued: count("queued"),
			failed: count("failed"),
			paused: this.paused,
			current: this.current
				? { id: this.current.id, title: jobTitle(this.current), import_id: this.current.import_id, started_at: this.current.started_at }
				: undefined,
		};
	}

	/** Latest import with its jobs, for the jobs panel. */
	async overview(): Promise<JobsOverview> {
		const state = await this.state();
		const imps = await q<ImportRow[]>(supabase.from("imports").select("*").order("created_at", { ascending: false }).limit(1), "imports");
		const imp = imps[0];
		if (!imp) return { state, jobs: [] };
		const subject = await getSubjectById(imp.subject_id);
		const jobs = await q<JobWithDoc[]>(
			supabase.from("jobs").select("*, documents!jobs_document_id_fkey(title)").eq("import_id", imp.id).order("created_at") as any,
			"jobs",
		);
		return {
			state,
			import: { id: imp.id, subject: subject.code, status: imp.status, report: imp.report, created_at: imp.created_at, finished_at: imp.finished_at },
			jobs: jobs.map((j) => ({
				id: j.id,
				kind: j.kind,
				title: jobTitle(j),
				status: j.status,
				error: j.error,
				attempts: j.attempts,
				started_at: j.started_at,
				finished_at: j.finished_at,
			})),
		};
	}

	private async broadcast(): Promise<void> {
		try {
			const s = await this.state();
			for (const l of this.listeners) l.state(s);
		} catch (err) {
			console.error(`[jobs] state failed: ${(err as Error).message}`);
		}
	}

	/** Next runnable job: oldest queued; a graph job only when its import has no other queued/running jobs. */
	private async nextJob(): Promise<JobWithDoc | undefined> {
		const queued = await q<JobWithDoc[]>(
			supabase.from("jobs").select("*, documents!jobs_document_id_fkey(title)").eq("status", "queued").order("created_at") as any,
			"jobs",
		);
		for (const j of queued) {
			if (j.kind === "document") return j;
			const others = await q<{ id: string }[]>(
				supabase.from("jobs").select("id").eq("import_id", j.import_id).eq("kind", "document").in("status", ["queued", "running"]),
				"jobs",
			);
			if (others.length === 0) return j;
		}
		return undefined;
	}

	private async tick(): Promise<void> {
		if (this.ticking || this.current || this.paused) return;
		this.ticking = true;
		try {
			while (!this.paused) {
				const job = await this.nextJob();
				if (!job) break;
				await this.run(job);
			}
		} catch (err) {
			console.error(`[jobs] runner error: ${(err as Error).message}`);
			this.toast(`Jobbkön stoppade: ${(err as Error).message}`, "error");
			this.paused = true;
		} finally {
			this.ticking = false;
			await this.broadcast();
		}
	}

	private async run(job: JobWithDoc): Promise<void> {
		const startedAt = new Date().toISOString();
		await updateJob(job.id, { status: "running", host: HOST, attempts: job.attempts + 1, started_at: startedAt, error: null, finished_at: null });
		await q(supabase.from("imports").update({ status: "running" }).eq("id", job.import_id).eq("status", "queued"), "imports");
		this.current = { ...job, started_at: startedAt, status: "running" };
		await this.broadcast();
		console.log(`[jobs] start ${job.kind} ${jobTitle(job)} [${job.id}]`);

		let errorMessage: string | undefined;
		let limitHit = false;
		try {
			// Re-run: replace only what this job wrote earlier (exams are replaced by save_exam itself).
			if (job.attempts > 0) await q(supabase.from("item_sources").delete().eq("job_id", job.id), "item_sources");

			if (process.env.JOBS_SIMULATE_LIMIT === "1") {
				errorMessage = "Simulated usage limit (JOBS_SIMULATE_LIMIT=1)";
				limitHit = true;
			} else {
				const imp = await getImport(job.import_id);
				const subject = await getSubjectById(imp.subject_id);
				const def = loadAgent(job.kind === "graph" ? "ExtractorGraph" : "ExtractorDocument");
				const prompt = job.kind === "graph" ? await graphPrompt(subject, imp) : await documentPrompt(subject, job);
				const session = await createSessionForAgent(def, { toolContext: { jobId: job.id }, sessionsDir: JOB_SESSIONS_DIR });
				this.session = session;
				try {
					await session.prompt(prompt, { expandPromptTemplates: false });
					const last = [...session.messages].reverse().find((m) => m.role === "assistant");
					if (last && last.role === "assistant" && last.stopReason === "error") {
						errorMessage = last.errorMessage ?? "Model request failed";
						limitHit = LIMIT_RE.test(errorMessage);
					} else if (last && last.role === "assistant" && last.stopReason === "aborted") {
						errorMessage = "Aborted";
					}
				} finally {
					session.dispose();
					this.session = undefined;
				}
			}
		} catch (err) {
			errorMessage = (err as Error).message ?? String(err);
			limitHit = LIMIT_RE.test(errorMessage);
		}

		const finished = takeFinished(job.id);
		this.current = undefined;
		const now = new Date().toISOString();
		if (finished) {
			await updateJob(job.id, { status: "done", finished_at: now, error: null });
			await this.onDone(job, finished.report);
			console.log(`[jobs] done ${jobTitle(job)}`);
		} else if (limitHit) {
			await updateJob(job.id, { status: "queued", started_at: null, error: errorMessage ?? null });
			this.paused = true;
			this.toast("Användningsgräns nådd – tryck Start för att fortsätta", "warning");
			console.log(`[jobs] usage limit: ${errorMessage}`);
		} else {
			const error = errorMessage ?? "The session ended without calling finish_job";
			await updateJob(job.id, { status: "failed", finished_at: now, error });
			this.toast(`Jobb misslyckades: ${jobTitle(job)}`, "error");
			console.log(`[jobs] failed ${jobTitle(job)}: ${error}`);
			if (job.kind === "graph") {
				await q(supabase.from("imports").update({ status: "failed", finished_at: now }).eq("id", job.import_id), "imports");
			}
		}
		await this.broadcast();
	}

	private async onDone(job: JobWithDoc, report: string): Promise<void> {
		const imp = await getImport(job.import_id);
		if (job.kind === "document" && job.document_id) {
			// A document counts as extracted when no other job of this import for it is still pending/failed.
			const pending = await q<{ id: string }[]>(
				supabase.from("jobs").select("id").eq("import_id", imp.id).eq("document_id", job.document_id).neq("status", "done").neq("id", job.id),
				"jobs",
			);
			if (pending.length === 0) {
				const ids = [job.document_id, job.solutions_document_id].filter((x): x is string => !!x);
				await q(supabase.from("documents").update({ extracted_at: new Date().toISOString() }).in("id", ids), "documents");
			}
			await renderNotes({ subjects: [imp.subject_id] });
			return;
		}
		// Graph pass: the import is done.
		await q(supabase.from("imports").update({ status: "done", report, finished_at: new Date().toISOString() }).eq("id", imp.id), "imports");
		await renderNotes({ subjects: [imp.subject_id] });
		const subject = await getSubjectById(imp.subject_id);
		this.toast(`Import klar: ${subject.code}`, "info");
		for (const l of this.listeners) l.report(subject.code, report);
	}
}

async function docLine(d: DocumentRow): Promise<string> {
	return `${d.title} [${d.id}] · kind ${d.kind} · ${d.page_count ?? "?"} pages${d.material_path ? ` · ${d.material_path}` : ""}`;
}

async function documentPrompt(subject: Subject, job: Job): Promise<string> {
	const doc = await getDocument(job.document_id!);
	const sol = job.solutions_document_id ? await getDocument(job.solutions_document_id) : undefined;
	const range = job.page_from ? `Pages ${job.page_from}–${job.page_to} only (of ${doc.page_count ?? "?"}).` : "The whole document.";
	return [
		`Import job for subject ${subject.code}${subject.name ? ` (${subject.name})` : ""}.`,
		"",
		`Document: ${await docLine(doc)}`,
		`Scope: ${range}`,
		sol ? `Solutions document: ${await docLine(sol)}` : "",
		"",
		"Current knowledge graph (all subjects). Reuse existing topics and items instead of creating duplicates:",
		await graphListing(),
		"",
		"Work through the document as described in your role and end with finish_job.",
	]
		.filter((l) => l !== "")
		.join("\n");
}

async function graphPrompt(subject: Subject, imp: ImportRow): Promise<string> {
	const jobs = await q<JobWithDoc[]>(
		supabase.from("jobs").select("*, documents!jobs_document_id_fkey(title)").eq("import_id", imp.id).eq("kind", "document").order("created_at") as any,
		"jobs",
	);
	const reports = jobs.map(
		(j) => `### ${jobTitle(j)} — ${j.status}${j.error ? ` (error: ${j.error})` : ""}\n${j.report ?? "(no report)"}`,
	);
	return [
		`Graph pass for subject ${subject.code}${subject.name ? ` (${subject.name})` : ""}, import [${imp.id}].`,
		"",
		"## Reports of this import's document jobs",
		reports.join("\n\n") || "(none)",
		"",
		"## Current knowledge graph (all subjects)",
		await graphListing(),
		"",
		`Use get_subject ${subject.code} for the required proofs and the weekly reference. Do the graph pass as described in your role and end with finish_job (the report is the final import report).`,
	].join("\n");
}

export const jobRunner = new JobRunner();
