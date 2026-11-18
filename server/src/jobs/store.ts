import { supabase } from "../supabase.ts";
import { getSubjectById, q, type Subject } from "../graph/store.ts";
import { ToolError } from "../tools/util.ts";
import type { ToolContext } from "../tools/registry.ts";

export type JobStatus = "queued" | "running" | "done" | "failed" | "paused";

export interface Job {
	id: string;
	import_id: string;
	kind: "document" | "graph" | "cards";
	document_id: string | null;
	solutions_document_id: string | null;
	page_from: number | null;
	page_to: number | null;
	status: JobStatus;
	error: string | null;
	report: string | null;
	host: string | null;
	attempts: number;
	started_at: string | null;
	finished_at: string | null;
	created_at: string;
}

export interface ImportRow {
	id: string;
	subject_id: string;
	status: "queued" | "running" | "done" | "failed";
	report: string | null;
	created_at: string;
	finished_at: string | null;
}

export async function getJob(id: string): Promise<Job> {
	return q<Job>(supabase.from("jobs").select("*").eq("id", id).single(), "jobs");
}

export async function updateJob(id: string, patch: Partial<Job>): Promise<void> {
	await q(supabase.from("jobs").update(patch).eq("id", id), "update job");
}

export async function getImport(id: string): Promise<ImportRow> {
	return q<ImportRow>(supabase.from("imports").select("*").eq("id", id).single(), "imports");
}

/** The job and subject of a job session; throws for tools used outside a job. */
export async function jobContext(ctx: ToolContext, tool: string): Promise<{ job: Job; subject: Subject }> {
	if (!ctx.jobId) throw new ToolError(`${tool} can only be used inside an import job.`);
	const job = await getJob(ctx.jobId);
	const imp = await getImport(job.import_id);
	return { job, subject: await getSubjectById(imp.subject_id) };
}
