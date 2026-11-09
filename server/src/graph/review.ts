/**
 * Graph review + reserved exams (plan D2):
 *   analyze_graph       checklist of structural problems (topic cycles, misplaced items, wide topics, unlinked items)
 *   queue_graph_review  an import with only a graph job ("Granska grafen")
 *   list_exams          the subject's exams with reservation status (Extractor roles only)
 *   set_exam_reserved   reserve/unreserve an exam for final validation (job: extractor; chat: user)
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { emitGraphChanged } from "../events.ts";
import { notifyQueueChanged } from "../jobs/signals.ts";
import { supabase } from "../supabase.ts";
import type { ToolContext } from "../tools/registry.ts";
import { ok, ToolError } from "../tools/util.ts";
import { graphStructure, topicCycles } from "./course.ts";
import { getSubject, isUuid, q } from "./store.ts";

/** Topics above this many items are flagged as too wide (_Extraction: about 5–25 items). */
const WIDE_TOPIC = 25;

// ---------- analyze_graph ----------

export const analyzeGraph = defineTool({
	name: "analyze_graph",
	label: "Analyze graph",
	description:
		"Structure checklist for a subject's course graph (topics = nodes, topic edges derived from item prerequisites): topic cycles with the item links that cause them, items whose prerequisites are mostly in one other topic (possibly misplaced), very large topics, and subject items with no prerequisite links at all. Judge each point; nothing is changed.",
	parameters: Type.Object({ subject: Type.String({ description: "Course code" }) }),
	async execute(_id, p) {
		const g = await graphStructure(p.subject);
		const topicName = (id: string) => g.allTopics.find((t) => t.id === id)?.name ?? id;
		const item = (id: string) => g.allItems.find((i) => i.id === id);
		const itemName = (id: string) => item(id)?.name ?? id;
		const out: string[] = [
			`# Graph analysis · ${g.subject.code}`,
			`${g.topics.length} topics in the course graph (${[...g.layer.values()].filter((l) => l === "start").length} in the start layer), ${g.edges.length} topic edges.`,
			"",
		];

		// 1. Topic cycles.
		const cycles = topicCycles(g);
		out.push(`## 1. Topic cycles (${cycles.length})`);
		if (cycles.length === 0) out.push("- none");
		for (const comp of cycles) {
			const set = new Set(comp);
			out.push(`- Cycle between: ${comp.map(topicName).join(", ")}`);
			for (const e of g.edges.filter((x) => set.has(x.from) && set.has(x.to))) {
				out.push(`  - ${topicName(e.to)} → requires ${topicName(e.from)} (${e.weight} link${e.weight === 1 ? "" : "s"}${e.broken ? ", the weakest: drawn dashed" : ""}):`);
				for (const l of e.links) out.push(`    - "${itemName(l.item)}" requires "${itemName(l.prerequisite)}"`);
			}
		}
		out.push("");

		// 2. Items whose prerequisites are mostly in one other topic.
		const topicOf = new Map(g.allItems.map((i) => [i.id, i.topic_id]));
		const misplaced: string[] = [];
		for (const [tid, its] of g.nodeItems) {
			for (const it of its) {
				const pre = g.itemEdges.filter((e) => e.item_id === it.id).map((e) => e.prerequisite_id);
				if (pre.length < 2) continue;
				const counts = new Map<string, number>();
				for (const x of pre) {
					const t = topicOf.get(x);
					if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
				}
				const own = counts.get(tid) ?? 0;
				for (const [other, n] of counts) {
					if (other !== tid && n > pre.length / 2 && n > own) {
						const usedBy = g.itemEdges.filter((e) => e.prerequisite_id === it.id).length;
						misplaced.push(
							`- "${it.name}" (${topicName(tid)}): ${n} of ${pre.length} prerequisites in ${topicName(other)}, ${own} in its own topic; required by ${usedBy} item${usedBy === 1 ? "" : "s"}.`,
						);
					}
				}
			}
		}
		out.push(`## 2. Possibly misplaced items (${misplaced.length}; often fine: judge each)`, ...(misplaced.length ? misplaced : ["- none"]), "");

		// 3. Very large topics.
		const wide = [...g.nodeItems.entries()].filter(([tid]) => g.allItems.filter((i) => i.topic_id === tid).length > WIDE_TOPIC);
		out.push(`## 3. Very large topics (> ${WIDE_TOPIC} items) (${wide.length})`);
		if (wide.length === 0) out.push("- none");
		for (const [tid] of wide) out.push(`- ${topicName(tid)}: ${g.allItems.filter((i) => i.topic_id === tid).length} items (all subjects)`);
		out.push("");

		// 4. Subject items without any prerequisite links.
		const linked = new Set(g.itemEdges.flatMap((e) => [e.item_id, e.prerequisite_id]));
		const lonely = [...g.roleOf.keys()].filter((id) => !linked.has(id)).map((id) => item(id)).filter((i) => !!i);
		out.push(`## 4. Subject items with no prerequisite links at all (${lonely.length})`);
		if (lonely.length === 0) out.push("- none");
		for (const i of lonely) out.push(`- "${i!.name}" (${topicName(i!.topic_id)}, ${g.roleOf.get(i!.id)})`);
		return ok(out.join("\n"));
	},
});

// ---------- queue_graph_review ----------

export const queueGraphReview = defineTool({
	name: "queue_graph_review",
	label: "Queue graph review",
	description:
		'"Granska grafen": queue a standalone graph pass for a subject (an import with only a graph job, no new documents). It reviews the structure, reserves exams and writes a report. Runs when the user presses Start in the jobs panel.',
	parameters: Type.Object({ subject: Type.String({ description: "Course code" }) }),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const imp = await q<{ id: string }>(supabase.from("imports").insert({ subject_id: s.id }).select("id").single(), "imports");
		await q(supabase.from("jobs").insert({ import_id: imp.id, kind: "graph" }), "jobs");
		notifyQueueChanged();
		return ok(`Queued a graph review [${imp.id}] for ${s.code}. The user starts it with Start in the jobs panel.`);
	},
});

// ---------- exams ----------

interface ExamRow {
	id: string;
	subject_id: string;
	label: string | null;
	date: string | null;
	total_points: number | null;
	solutions_document_id: string | null;
	reserved: boolean;
	reserved_by: "extractor" | "user" | null;
	reserved_reason: string | null;
	exam_problems: { id: string; points: number | null; solution_sv: string | null }[];
}

async function examsOf(subjectId: string): Promise<ExamRow[]> {
	return q<ExamRow[]>(
		supabase
			.from("exams")
			.select("id, subject_id, label, date, total_points, solutions_document_id, reserved, reserved_by, reserved_reason, exam_problems(id, points, solution_sv)")
			.eq("subject_id", subjectId)
			.order("date", { ascending: false }) as any,
		"exams",
	);
}

/** Exercises that used parts of these exam problems (exam problem id → count). */
async function exerciseUse(problemIds: string[]): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	if (problemIds.length === 0) return out;
	const rows = await q<{ exam_problem_id: string }[]>(supabase.from("exercises").select("exam_problem_id").in("exam_problem_id", problemIds), "exercises");
	for (const r of rows) out.set(r.exam_problem_id, (out.get(r.exam_problem_id) ?? 0) + 1);
	return out;
}

export const listExams = defineTool({
	name: "list_exams",
	label: "List exams",
	description:
		"The subject's saved past exams (newest first): id, label, date, points, whether solutions exist, number of parts, reservation status (reserved, by extractor/user, reason) and how many exercises used its parts.",
	parameters: Type.Object({ subject: Type.String({ description: "Course code" }) }),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const exams = await examsOf(s.id);
		if (exams.length === 0) return ok(`No exams saved for ${s.code}.`);
		const use = await exerciseUse(exams.flatMap((e) => e.exam_problems.map((x) => x.id)));
		const reserved = exams.filter((e) => e.reserved).length;
		const out = [`${exams.length} exams for ${s.code}, ${reserved} reserved.`];
		for (const e of exams) {
			const used = e.exam_problems.reduce((n, x) => n + (use.get(x.id) ?? 0), 0);
			const withSol = e.solutions_document_id || e.exam_problems.some((x) => x.solution_sv?.trim());
			const res = e.reserved
				? `RESERVED by ${e.reserved_by ?? "?"}${e.reserved_reason ? ` (${e.reserved_reason})` : ""}`
				: e.reserved_by === "user"
					? `not reserved (set by the user${e.reserved_reason ? `: ${e.reserved_reason}` : ""})`
					: "not reserved";
			out.push(
				`- [${e.id}] ${e.label ?? "?"} · ${e.date ?? "no date"} · ${e.exam_problems.length} parts${e.total_points !== null ? ` · ${e.total_points} p` : ""} · solutions: ${withSol ? "yes" : "no"} · ${res} · used as exercises: ${used}`,
			);
		}
		return ok(out.join("\n"));
	},
});

async function resolveExam(ref: string): Promise<ExamRow> {
	const r = ref.trim();
	const sel = supabase
		.from("exams")
		.select("id, subject_id, label, date, total_points, solutions_document_id, reserved, reserved_by, reserved_reason, exam_problems(id, points, solution_sv)");
	const rows = await q<ExamRow[]>((isUuid(r) ? sel.eq("id", r) : sel.ilike("label", r)) as any, "exams");
	if (rows.length === 0) throw new ToolError(`Unknown exam "${ref}". Use list_exams.`);
	if (rows.length > 1) throw new ToolError(`"${ref}" matches ${rows.length} exams; use the exam id.`);
	return rows[0];
}

function buildSetExamReserved(ctx: ToolContext) {
	return defineTool({
		name: "set_exam_reserved",
		label: "Set exam reserved",
		description:
			"Reserve an exam for final validation (hidden from the Quizzer and Teacher), or release it. In an import job the change is recorded as made by the extractor, and exams whose reservation the user set are refused; in the chat it is recorded as the user's choice. An exam whose parts have been used as exercises can't be reserved.",
		parameters: Type.Object({
			exam: Type.String({ description: "Exam id or label" }),
			reserved: Type.Boolean(),
			reason: Type.String({ description: "Swedish, short: why it is (not) reserved" }),
		}),
		async execute(_id, p) {
			const e = await resolveExam(p.exam);
			const by = ctx.jobId ? ("extractor" as const) : ("user" as const);
			if (by === "extractor" && e.reserved_by === "user") {
				throw new ToolError(`Refused: the user set the reservation of ${e.label ?? e.id} (${e.reserved ? "reserved" : "not reserved"}). Only the user can change it.`);
			}
			const reason = p.reason.trim();
			if (p.reserved && !reason) throw new ToolError("Give a reason for the reservation.");
			if (p.reserved) {
				const used = await exerciseUse(e.exam_problems.map((x) => x.id));
				const n = [...used.values()].reduce((a, b) => a + b, 0);
				if (n > 0) throw new ToolError(`Refused: ${n} exercise(s) already used parts of ${e.label ?? e.id}, so it can't serve as an unseen validation exam.`);
			}
			await q(
				supabase.from("exams").update({ reserved: p.reserved, reserved_by: by, reserved_reason: reason || null }).eq("id", e.id),
				"exams",
			);
			emitGraphChanged();
			return ok(`${e.label ?? e.id}: ${p.reserved ? "reserved" : "not reserved"} (set by ${by}${reason ? `: ${reason}` : ""}).`);
		},
	});
}

export const REVIEW_TOOLS = [analyzeGraph, queueGraphReview, listExams];
export const REVIEW_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [["set_exam_reserved", buildSetExamReserved]];
