import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getDocument, getSubject, q } from "../graph/store.ts";
import { supabase } from "../supabase.ts";
import type { ToolContext } from "../tools/registry.ts";
import { ok, ToolError } from "../tools/util.ts";
import { markFinished, notifyQueueChanged } from "./signals.ts";
import type { ImportRow, Job } from "./store.ts";
import { jobContext, updateJob } from "./store.ts";

export const queueImport = defineTool({
	name: "queue_import",
	label: "Queue import",
	description:
		"Create an import for a subject: one background job per document (or page range of a big document; an exam and its separate solutions document form one job), plus a final graph pass appended automatically. Jobs run one at a time on Opus once the user presses Start in the jobs panel.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code" }),
		jobs: Type.Array(
			Type.Object({
				document_id: Type.String(),
				solutions_document_id: Type.Optional(Type.String({ description: "Separate solutions document for an exam" })),
				page_from: Type.Optional(Type.Integer({ description: "First page (1-based) for a page-range job" })),
				page_to: Type.Optional(Type.Integer({ description: "Last page (inclusive)" })),
			}),
			{ minItems: 1 },
		),
	}),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const lines: string[] = [];
		for (const j of p.jobs) {
			const d = await getDocument(j.document_id);
			if (d.subject_id !== s.id) throw new ToolError(`Document ${d.title} [${d.id}] belongs to another subject.`);
			if (j.solutions_document_id) {
				const sd = await getDocument(j.solutions_document_id);
				if (sd.subject_id !== s.id) throw new ToolError(`Document ${sd.title} [${sd.id}] belongs to another subject.`);
			}
			if ((j.page_from === undefined) !== (j.page_to === undefined)) throw new ToolError("Give both page_from and page_to, or neither.");
			if (j.page_from !== undefined && j.page_to !== undefined) {
				if (j.page_from < 1 || j.page_to < j.page_from || (d.page_count && j.page_to > d.page_count)) {
					throw new ToolError(`Invalid page range ${j.page_from}–${j.page_to} for ${d.title} (${d.page_count ?? "?"} pages).`);
				}
			}
			lines.push(`- ${d.title}${j.page_from ? ` p. ${j.page_from}–${j.page_to}` : ""}${j.solutions_document_id ? " (+ solutions)" : ""}`);
		}
		const imp = await q<ImportRow>(supabase.from("imports").insert({ subject_id: s.id }).select("*").single(), "imports");
		// created_at order = run order: insert one by one.
		for (const j of p.jobs) {
			await q(
				supabase.from("jobs").insert({
					import_id: imp.id,
					kind: "document",
					document_id: j.document_id,
					solutions_document_id: j.solutions_document_id ?? null,
					page_from: j.page_from ?? null,
					page_to: j.page_to ?? null,
				}),
				"jobs",
			);
		}
		await q(supabase.from("jobs").insert({ import_id: imp.id, kind: "graph" }), "jobs");
		notifyQueueChanged();
		return ok(`Queued import [${imp.id}] for ${s.code}: ${p.jobs.length} document jobs + graph pass.\n${lines.join("\n")}\nThe user starts the queue with Start in the jobs panel.`);
	},
});

export const jobStatus = defineTool({
	name: "job_status",
	label: "Job status",
	description: "Status of an import (default: the latest one): job counts, failed jobs with errors, and the final report when done.",
	parameters: Type.Object({ import_id: Type.Optional(Type.String()) }),
	async execute(_id, p) {
		const imp = p.import_id
			? (await q<ImportRow[]>(supabase.from("imports").select("*").eq("id", p.import_id), "imports"))[0]
			: (await q<ImportRow[]>(supabase.from("imports").select("*").order("created_at", { ascending: false }).limit(1), "imports"))[0];
		if (!imp) return ok("No imports yet.");
		const jobs = await q<(Job & { documents: { title: string } | null })[]>(
			supabase.from("jobs").select("*, documents!jobs_document_id_fkey(title)").eq("import_id", imp.id).order("created_at") as any,
			"jobs",
		);
		const count = (st: string) => jobs.filter((j) => j.status === st).length;
		const title = (j: (typeof jobs)[number]) =>
			j.kind === "graph" ? "Graph pass" : `${j.documents?.title ?? j.document_id}${j.page_from ? ` p. ${j.page_from}–${j.page_to}` : ""}`;
		const out = [
			`Import [${imp.id}] · ${imp.status} · created ${imp.created_at}`,
			`Jobs: ${count("done")} done, ${count("running")} running, ${count("queued")} queued, ${count("failed")} failed (of ${jobs.length})`,
		];
		for (const j of jobs.filter((x) => x.status === "failed")) out.push(`- FAILED ${title(j)} [${j.id}]: ${j.error ?? "?"}`);
		if (imp.report) out.push("", "## Report", imp.report);
		return ok(out.join("\n"));
	},
});

function buildFinishJob(ctx: ToolContext) {
	return defineTool({
		name: "finish_job",
		label: "Finish job",
		description:
			"Finish this import job. Call exactly once, at the very end. report: what was done (Swedish, concise; for the graph pass: the final import report). uncertainties: everything uncertain the user should check (Swedish).",
		parameters: Type.Object({
			report: Type.String(),
			uncertainties: Type.Array(Type.String()),
		}),
		async execute(_id, p) {
			const { job } = await jobContext(ctx, "finish_job");
			const report = p.uncertainties.length ? `${p.report.trim()}\n\n**Osäkerheter:**\n${p.uncertainties.map((u) => `- ${u}`).join("\n")}` : p.report.trim();
			await updateJob(job.id, { report });
			markFinished(job.id, { report, uncertainties: p.uncertainties });
			return ok("Job finished. Stop here; do not call more tools.");
		},
	});
}

export const JOB_TOOLS = [queueImport, jobStatus];
export const JOB_TOOL_FACTORIES = [["finish_job", buildFinishJob]] as const;
