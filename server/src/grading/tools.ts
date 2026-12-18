/**
 * Grader tools (Archive/grader.md §4.1): tenta check (start_tenta_check, get_topic_exam_problems, ask_written),
 * mock exams on reserved exams (show_mock: the ONLY path to reserved problems), free grading
 * (start_free_grading), grading (grade_problem, also regrades) and finish_grading. set_mastery and the
 * difficulty tools are shared (mastery/tools.ts) and accept a grading run id.
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getSubject, getSubjectById, loadGraph, q, resolveItem, resolveTopic } from "../graph/store.ts";
import { difficultiesOf, type Level, localDate, masteryOf } from "../mastery/store.ts";
import { fmtLevels } from "../mastery/tools.ts";
import { emitPauseChanged } from "../pause.ts";
import type { GradingResultData, GradingSummaryData, ImageAttachment, MockCardData, WrittenAnswer, WrittenProblem } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import { getActiveTeachingRun, type TeachingRun } from "../teaching/store.ts";
import type { ToolContext } from "../tools/registry.ts";
import { ok, ToolError } from "../tools/util.ts";
import {
	activeFreeRunIds,
	activeTentaCheck,
	byNumber,
	createGradingRun,
	elapsedNow,
	type ExamPartRow,
	examLabel,
	examParts,
	finishFreeRuns,
	type GradedPart,
	type GradedProblem,
	gradedExamPartIds,
	gradedProblemsOfRun,
	getExam,
	getGradedProblem,
	getGradingRun,
	type GradingRun,
	insertGradedProblem,
	mockProblems,
	recomputeRunTotals,
	runSubjectCode,
	updateGradedProblem,
	updateGradingRun,
	writtenProblem,
} from "./store.ts";

const clip = (s: string | null | undefined, max: number) => {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const fmtP = (n: number) => `${Math.round(n * 100) / 100}`;

async function names() {
	const { items, topics } = await loadGraph();
	return {
		item: (id: string | null) => (id ? (items.find((i) => i.id === id)?.name ?? id) : "–"),
		topic: (id: string) => topics.find((t) => t.id === id)?.name ?? id,
	};
}

async function teachingLabel(run: TeachingRun): Promise<{ subject: string; topic: string }> {
	const [s, n] = await Promise.all([getSubjectById(run.subject_id), names()]);
	return { subject: s.code, topic: n.topic(run.topic_id) };
}

/** Official answer + solution of a real problem (for grading; never shown before grading). */
function officialSolution(parts: ExamPartRow[]): string {
	return parts
		.map((p) => {
			const head = parts.length > 1 || p.part ? `**${p.number}${p.part ?? ""}**` : "";
			const answer = p.answer_sv ? `Svar: ${p.answer_sv}` : "";
			return [head, answer, p.solution_sv ?? ""].filter(Boolean).join("\n\n");
		})
		.join("\n\n");
}

function fmtProblemForModel(wp: WrittenProblem): string[] {
	return [
		...(wp.stem ? [`Stem: ${wp.stem}`] : []),
		...wp.parts.map((x) => `- ${x.part ? `${x.part}) ` : ""}${x.points !== null ? `(${fmtP(x.points)} p) ` : ""}${x.text}`),
	];
}

// ---------- start_tenta_check ----------

export const startTentaCheck = defineTool({
	name: "start_tenta_check",
	label: "Start tenta check",
	description:
		"Start (or resume) the tenta check of a teaching run (from the start line \"Tenta: <topic> (<subject>) [<teaching run id>]\"). Opens a grading run (kind tenta_check) or reuses the unfinished one, and returns its id plus the lesson plan's items (skipped excluded) with their levels and open difficulties (with ids). It does not return teaching notes or summaries. Next: get_topic_exam_problems.",
	parameters: Type.Object({ teaching_run_id: Type.String() }),
	async execute(_id, p) {
		const teaching = await getActiveTeachingRun(p.teaching_run_id);
		const planIds = teaching.plan.filter((e) => e.status !== "skipped").map((e) => e.item_id);
		if (planIds.length === 0) throw new ToolError("The teaching run has no lesson plan yet.");
		const existing = await activeTentaCheck(teaching.id);
		const run = existing ?? (await createGradingRun({ subject_id: teaching.subject_id, kind: "tenta_check", teaching_run_id: teaching.id, status: "active" }));
		const [{ subject, topic }, mastery, diffs, n, graded] = await Promise.all([
			teachingLabel(teaching),
			masteryOf(planIds),
			difficultiesOf(planIds, true),
			names(),
			existing ? gradedProblemsOfRun(run.id) : Promise.resolve([] as GradedProblem[]),
		]);
		const out = [
			`Grading run [${run.id}] · tenta check · ${existing ? `RESUMED (started ${localDate(run.started_at)})` : "new"} · ${subject} · topic ${topic} · teaching run [${teaching.id}]`,
			"",
			"## Plan items",
		];
		for (const id of planIds) {
			const row = (l: Level) => mastery.find((m) => m.item_id === id && m.level === l);
			const d = diffs.filter((x) => x.item_id === id);
			out.push(
				`- [${id}] ${n.item(id)}`,
				...fmtLevels(row, "  "),
				`  Open difficulties: ${d.length ? d.map((x) => `[${x.id}] ${x.text} (${localDate(x.created_at)})`).join("; ") : "–"}`,
			);
		}
		if (graded.length) {
			out.push("", `## Already graded in this check (${graded.length})`, ...graded.map((g) => `- [${g.id}] ${clip(g.problem_text, 80)}: ${fmtP(g.points)}/${fmtP(g.max_points)} p`));
		}
		out.push("", `Next: get_topic_exam_problems("${teaching.id}"), pick 1–2 unseen problems and show them with ask_written("${run.id}", …).`);
		return ok(out.join("\n"));
	},
});

// ---------- get_topic_exam_problems (moved from the Teacher) ----------

type TopicExamPart = ExamPartRow & {
	exams: { id: string; label: string | null; date: string | null; reserved: boolean; subject_id: string } | null;
};

export const getTopicExamProblems = defineTool({
	name: "get_topic_exam_problems",
	label: "Get topic exam problems",
	description:
		"For the tenta check of a teaching run: the past exam problems of the run's course (non-reserved exams) with at least one part tagged with an item of the run's lesson plan (skipped items excluded). Grouped per problem: exam id, exam label, problem number, stem, total points, which plan items it covers, seen (whether any of its parts was already asked as an exercise or graded, in any run), and all parts (exam part id, part, points, text, tagged items, answer). The official solutions come with ask_written for the chosen problems. Unseen problems first, then by how many plan items they cover.",
	parameters: Type.Object({ teaching_run_id: Type.String() }),
	async execute(_id, p) {
		const run = await getActiveTeachingRun(p.teaching_run_id);
		const planIds = run.plan.filter((e) => e.status !== "skipped").map((e) => e.item_id);
		if (planIds.length === 0) throw new ToolError("The run has no lesson plan yet.");
		const tagged = await q<{ exam_problems: { exam_id: string; number: number; exams: { reserved: boolean; subject_id: string } | null } | null }[]>(
			supabase.from("problem_items").select("exam_problems(exam_id, number, exams(reserved, subject_id))").in("item_id", planIds) as any,
			"problem_items",
		);
		const keys = new Set<string>();
		for (const r of tagged) {
			const x = r.exam_problems;
			if (!x?.exams || x.exams.reserved || x.exams.subject_id !== run.subject_id) continue;
			keys.add(`${x.exam_id}#${x.number}`);
		}
		const { topic } = await teachingLabel(run);
		if (keys.size === 0) return ok(`No exam problems are tagged with the plan items of ${topic}. Generate one exam-level problem with a complete solution for the check (ask_written with generated) and say so.`);
		const examIds = [...new Set([...keys].map((k) => k.split("#")[0]!))];
		const parts = (
			await q<TopicExamPart[]>(
				supabase
					.from("exam_problems")
					.select(
						"id, exam_id, number, part, points, stem_sv, text_sv, text_original, answer_sv, solution_sv, page, has_figure, exams(id, label, date, reserved, subject_id), problem_items(item_id)",
					)
					.in("exam_id", examIds) as any,
				"exam_problems",
			)
		).filter((x) => keys.has(`${x.exam_id}#${x.number}`) && x.exams && !x.exams.reserved);
		const [seenRows, gradedParts] = await Promise.all([
			q<{ exam_problem_id: string }[]>(
				supabase
					.from("exercises")
					.select("exam_problem_id, exercise_attempts!inner(id)")
					.in(
						"exam_problem_id",
						parts.map((x) => x.id),
					) as any,
				"exercises",
			),
			gradedExamPartIds(parts),
		]);
		const seenParts = new Set([...seenRows.map((r) => r.exam_problem_id), ...gradedParts]);
		const n = await names();
		const plan = new Set(planIds);
		const problems = [...keys]
			.map((k) => {
				const ps = parts.filter((x) => `${x.exam_id}#${x.number}` === k).sort((a, b) => (a.part ?? "").localeCompare(b.part ?? ""));
				const covers = [...new Set(ps.flatMap((x) => x.problem_items.map((t) => t.item_id)).filter((id) => plan.has(id)))];
				const points = ps.reduce((s, x) => s + (x.points === null ? 0 : Number(x.points)), 0);
				return { parts: ps, covers, points, seen: ps.some((x) => seenParts.has(x.id)), exam: ps[0]?.exams };
			})
			.filter((x) => x.parts.length > 0)
			.sort(
				(a, b) =>
					Number(a.seen) - Number(b.seen) ||
					b.covers.length - a.covers.length ||
					(b.exam?.date ?? "").localeCompare(a.exam?.date ?? "") ||
					a.parts[0]!.number - b.parts[0]!.number,
			);
		const unseen = problems.filter((x) => !x.seen).length;
		const out = [`${problems.length} exam problems cover the plan items of ${topic} (${unseen} unseen).`];
		for (const pr of problems) {
			const first = pr.parts[0]!;
			const stem = pr.parts.find((x) => x.stem_sv)?.stem_sv;
			out.push(
				"",
				`## ${pr.exam?.label ?? "?"} [exam_id ${first.exam_id}] · uppgift ${first.number} · ${pr.points ? `${pr.points} p` : "points unknown"} · ${pr.seen ? "SEEN" : "unseen"}`,
				`Covers plan items: ${pr.covers.map(n.item).join(", ") || "–"}`,
				...(stem ? [`Stem: ${stem}`] : []),
			);
			for (const x of pr.parts) {
				out.push(
					`### [${x.id}] ${x.number}${x.part ?? ""}${x.points !== null ? ` · ${x.points} p` : ""}${seenParts.has(x.id) ? " · seen" : ""}`,
					`Items: ${x.problem_items.map((t) => n.item(t.item_id)).join(", ") || "–"}`,
					`Text: ${x.text_sv}`,
					`Answer: ${x.answer_sv ?? "–"}`,
				);
			}
		}
		return ok(out.join("\n"));
	},
});

// ---------- ask_written ----------

type ProblemInput = {
	exam_id?: string;
	number?: number;
	generated?: { text: string; solution: string; points: number; item_ids: string[] };
};

function buildAskWritten(ctx: ToolContext) {
	return defineTool({
		name: "ask_written",
		label: "Ask written",
		description:
			'Show the tenta card (tenta check runs only) and wait for the user\'s handwritten work. Each problem is either a real, non-reserved exam problem ({exam_id, number}: all its parts are shown with points, the original text and a figure page) or a generated one ({generated: {text, solution, points, item_ids}}: the card says it is generated). The user solves on paper and uploads photos per problem (or "Vet inte"). Returns the photos as images, labelled per problem, with the official answer and solution of the real problems (for grading; not shown to the user). Then grade each problem with grade_problem.',
		parameters: Type.Object({
			run_id: Type.String({ description: "The tenta check grading run" }),
			problems: Type.Array(
				Type.Object({
					exam_id: Type.Optional(Type.String({ description: "Real problem: the exam id (from get_topic_exam_problems)" })),
					number: Type.Optional(Type.Integer({ minimum: 1, description: "Real problem: the problem number" })),
					generated: Type.Optional(
						Type.Object({
							text: Type.String({ description: "Swedish, Markdown + LaTeX; parts written a), b), … with their points" }),
							solution: Type.String({ description: "Your complete solution (Swedish), the grading key; not shown before grading" }),
							points: Type.Number({ exclusiveMinimum: 0, description: "Total points, about one exam problem's worth" }),
							item_ids: Type.Array(Type.String(), { minItems: 1, description: "Item ids or names it tests" }),
						}),
					),
				}),
				{ minItems: 1, maxItems: 2, description: "1–2 problems" },
			),
		}),
		async execute(toolCallId, p, signal) {
			if (!ctx.ui) throw new ToolError("ask_written needs the web chat (no UI in this session).");
			const run = await getGradingRun(p.run_id);
			if (run.kind !== "tenta_check") throw new ToolError("ask_written is only for tenta check runs (a mock uses show_mock).");
			if (run.status === "finished") throw new ToolError("This tenta check is already finished.");
			const shown: WrittenProblem[] = [];
			const official: (string | null)[] = [];
			for (const [i, x] of (p.problems as ProblemInput[]).entries()) {
				const name = `Problem ${i + 1}`;
				if (x.generated) {
					if (x.exam_id || x.number !== undefined) throw new ToolError(`${name}: give either exam_id + number or generated, not both.`);
					const g = x.generated;
					if (!g.text.trim() || !g.solution.trim()) throw new ToolError(`${name}: text and solution must not be empty.`);
					if (!(g.points > 0)) throw new ToolError(`${name}: points must be > 0.`);
					for (const ref of g.item_ids) await resolveItem(ref);
					shown.push({ exam_id: null, number: null, label: "Genererad uppgift", stem: null, parts: [{ part: null, points: g.points, text: g.text, text_original: null }], points: g.points, generated: true, figure: null });
					official.push(null);
					continue;
				}
				if (!x.exam_id || x.number === undefined) throw new ToolError(`${name}: give exam_id + number (real problem) or generated.`);
				const exam = await getExam(x.exam_id);
				if (exam.reserved) throw new ToolError(`${name}: unknown exam ${x.exam_id}.`);
				if (exam.subject_id !== run.subject_id) throw new ToolError(`${name}: the exam belongs to another subject.`);
				const parts = byNumber(await examParts(exam.id)).get(x.number);
				if (!parts?.length) throw new ToolError(`${name}: ${examLabel(exam)} has no problem ${x.number}.`);
				if (shown.some((s) => s.exam_id === exam.id && s.number === x.number)) throw new ToolError(`${name} is listed twice.`);
				shown.push(writtenProblem(exam, parts));
				official.push(officialSolution(parts));
			}

			const state: WrittenState = { run_id: run.id, shown, official };
			let answer;
			try {
				answer = await ctx.ui.askWritten({ id: toolCallId, run_id: run.id, problems: shown }, signal, { tool: "ask_written", state, askedAt: new Date() });
			} catch (err) {
				throw new ToolError(writtenNotAnswered((err as Error).message));
			}
			return finishWritten(state, answer);
		},
	});
}

/** ask_written's state between showing the card and finishing it (saved for card restore; contains the official solutions). */
export interface WrittenState {
	run_id: string;
	shown: WrittenProblem[];
	official: (string | null)[];
}

/** ask_written's error text when the card was not answered (Stop, chat closed). */
export const writtenNotAnswered = (reason: string) => `The card was not answered: ${reason}`;

/** ask_written's second half: the photos, labelled per problem, with the official solutions. */
export async function finishWritten(s: WrittenState, answer: WrittenAnswer) {
	const run = await getGradingRun(s.run_id);
	if (run.status === "finished") throw new ToolError("This tenta check is already finished.");
	const { shown, official } = s;
	if (!Array.isArray(answer.problems) || answer.problems.length !== shown.length) throw new ToolError("The UI sent an answer for the wrong number of problems.");

	const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
	const head = [`Tenta card handed in (grading run [${run.id}]). Grade each problem with grade_problem right after reading it.`];
	content.push({ type: "text", text: head.join("\n") });
	let photo = 0;
	for (const [i, wp] of shown.entries()) {
		const imgs: ImageAttachment[] | null = answer.problems[i]!.images;
		const ref = wp.generated ? "generated (pass text + solution to grade_problem)" : `exam_id ${wp.exam_id}, number ${wp.number}`;
		const lines = [
			"",
			`## Problem ${i + 1}: ${wp.label} · ${fmtP(wp.points)} p · ref: ${ref}`,
			...fmtProblemForModel(wp),
			...(official[i] ? ["", "Official answer and solution (for grading only):", official[i]!] : []),
			"",
			imgs === null || imgs.length === 0
				? "Handed in: VET INTE (nothing handed in). Grade it with transcription null and 0 points."
				: `Handed in: ${imgs.length} photo${imgs.length > 1 ? "s" : ""} (photo ${photo + 1}${imgs.length > 1 ? `–${photo + imgs.length}` : ""}), below.`,
		];
		content.push({ type: "text", text: lines.join("\n") });
		for (const img of imgs ?? []) {
			photo++;
			content.push({ type: "text", text: `Problem ${i + 1}, photo ${photo}:` });
			content.push({ type: "image", data: img.data, mimeType: img.mimeType });
		}
	}
	return { content, details: undefined };
}

// ---------- show_mock ----------

function buildShowMock(ctx: ToolContext) {
	return defineTool({
		name: "show_mock",
		label: "Show mock",
		description:
			'Show the mock exam card of a Provtenta (start line "Provtenta [<run id>]"; mock runs only) and return at once. The card has the timer, the phases (writing → Avsluta skrivningen → upload → Lämna in) and the problems. Returns the state (status, time used / allowed, already graded problems) and every chosen problem with its OFFICIAL answer and solution, for grading after "Provtenta inlämnad". Never reveal anything about the content before that.',
		parameters: Type.Object({ run_id: Type.String() }),
		async execute(_id, p) {
			if (!ctx.ui) throw new ToolError("show_mock needs the web chat (no UI in this session).");
			const run = await getGradingRun(p.run_id);
			if (run.kind !== "mock") throw new ToolError("show_mock is only for mock exam runs.");
			const { exam, problems } = await mockProblems(run);
			const [subject, graded] = await Promise.all([getSubjectById(run.subject_id), gradedProblemsOfRun(run.id)]);
			const shown = problems.map((x) => writtenProblem(exam, x.parts));
			const total = shown.reduce((s, x) => s + x.points, 0);
			const used = elapsedNow(run);
			const mm = (s: number) => `${Math.floor(s / 60)} min`;
			const status =
				run.status === "finished"
					? "FINISHED (already graded; the card shows it as done)"
					: run.status === "submitted"
						? "SUBMITTED but not finished (grading was interrupted): the user uploads the photos again on the card and presses Lämna in; then grade the problems not graded yet (regrade_of for the graded ones only if the user objects)"
						: run.writing_ended_at
							? "WRITING ENDED (upload phase): the user uploads photos and presses Lämna in"
							: "WRITING: the user writes on paper";
			const out = [
				`Mock [${run.id}] · ${subject.code} · ${examLabel(exam)} · ${run.problem_numbers ? `problems ${run.problem_numbers.join(", ")}` : "whole exam"} · ${fmtP(total)} p`,
				`Status: ${status}`,
				`Time: ${mm(used)} used of ${mm(run.duration_s ?? 0)} allowed${used > (run.duration_s ?? 0) ? " (OVERTIME)" : ""}`,
				`Grade limits: ${subject.exam_info?.grade_limits ?? "–"} (total ${subject.exam_info?.total_points ?? "?"} p; scale them to the chosen points for a partial mock)`,
				`Aids: ${subject.exam_info?.aids ?? "–"}`,
				...(graded.length ? ["", `## Already graded (${graded.length})`, ...graded.map((g) => `- [${g.id}] uppgift ${g.problem_number}: ${fmtP(g.points)}/${fmtP(g.max_points)} p`)] : []),
				"",
				"## Problems (with the official answers and solutions, for grading only)",
			];
			for (const [i, x] of problems.entries()) {
				const wp = shown[i]!;
				out.push(
					"",
					`### Uppgift ${x.number} · ${fmtP(wp.points)} p · ref: exam_id ${exam.id}, number ${x.number}`,
					...fmtProblemForModel(wp),
					`Parts for grade_problem: ${x.parts.map((y) => `${y.part ?? "(none)"} = ${y.points ?? "?"} p`).join(", ")}`,
					"Official answer and solution:",
					officialSolution(x.parts),
				);
			}
			out.push("", run.status === "finished" ? "The mock is finished. Answer the user's questions about it." : "Now say at most one short sentence (e.g. Lycka till) and end your turn. Say nothing about the content.");
			const details: MockCardData = { run_id: run.id, subject: subject.code, exam_label: examLabel(exam), aids: subject.exam_info?.aids ?? null, problems: shown };
			return ok(out.join("\n"), details);
		},
	});
}

// ---------- start_free_grading ----------

function buildStartFreeGrading(ctx: ToolContext) {
	return defineTool({
		name: "start_free_grading",
		label: "Start free grading",
		description:
			"Open a free grading run for a subject (the free Grader chat: book problems, proofs, any handwritten work). Other unfinished free runs are closed. Several problems can be graded in one run; the run is closed when a new chat starts (finish_grading is optional).",
		parameters: Type.Object({ subject: Type.String({ description: "Course code" }) }),
		async execute(_id, p) {
			const subject = await getSubject(p.subject);
			await finishFreeRuns(await activeFreeRunIds());
			const run = await createGradingRun({ subject_id: subject.id, kind: "free", status: "active" });
			ctx.ui?.trackFreeRun?.(run.id);
			return ok(
				`Grading run [${run.id}] · free grading · ${subject.code}\nExam info: ${JSON.stringify(subject.exam_info ?? {})}\nIdentify the problem or theorem and the items it uses (list_graph, get_item; get_subject for required proofs), then grade with grade_problem.`,
			);
		},
	});
}

// ---------- grade_problem ----------

const partSchema = Type.Object({
	part: Type.Optional(Type.String({ description: 'The part label as in the problem ("a", "b", …); leave out for a problem without parts' })),
	max_points: Type.Number({ minimum: 0 }),
	points: Type.Number({ minimum: 0 }),
	comment: Type.String({ description: "Swedish, short: where points were lost and why, citing the exact line/step; the corrected piece when wrong" }),
});

function buildGradeProblem(ctx: ToolContext) {
	return defineTool({
		name: "grade_problem",
		label: "Grade problem",
		description:
			"Store the grading of one problem and show the result card (points per part, comments, feedback, unclear spots, the transcription and the solution). Real exam problem: exam_id + number (parts must match the exam's parts and their points). Generated tenta problem: text + solution (generated). Free problem: text (the problem as stated or transcribed), solution optional. transcription null = nothing handed in (Vet inte). regrade_of = a graded problem id of this run: overwrites that grading (after an objection) and updates its card. Returns the graded problem id: use it as attempt_ids in set_mastery.",
		parameters: Type.Object({
			run_id: Type.String(),
			exam_id: Type.Optional(Type.String({ description: "Real problem: the exam id" })),
			number: Type.Optional(Type.Integer({ minimum: 1, description: "Real problem: the problem number" })),
			text: Type.Optional(Type.String({ description: "Generated / free problem: the problem text (Swedish, Markdown + LaTeX)" })),
			solution: Type.Optional(Type.String({ description: "Generated problem: your key (required); free problem: optional reference solution" })),
			transcription: Type.Union([Type.String(), Type.Null()], {
				description: "Faithful Markdown/LaTeX transcription of the work, step by step, as written (mistakes included); null = nothing handed in",
			}),
			parts: Type.Array(partSchema, { minItems: 1, description: "Every part once (one entry without part for a problem without parts)" }),
			feedback: Type.String({ description: "Swedish, 1–3 sentences: the main error or gap, and what was good" }),
			unclear: Type.Array(Type.String(), { description: 'Unclear readings, e.g. "rad 3: läste som $e^{-x}$ ?"; [] when none' }),
			item_ids: Type.Array(Type.String(), { minItems: 1, description: "Item ids or names the problem tests" }),
			regrade_of: Type.Optional(Type.String({ description: "Graded problem id to overwrite (regrade after an objection)" })),
		}),
		async execute(_id, p) {
			const run = await getGradingRun(p.run_id);
			const items = [];
			for (const ref of p.item_ids) items.push(await resolveItem(ref));
			const itemIds = [...new Set(items.map((i) => i.id))];
			if (!p.feedback.trim()) throw new ToolError("feedback must not be empty.");
			const transcription = p.transcription === null ? null : p.transcription.trim() || null;
			const unclear = p.unclear.map((u) => u.trim()).filter(Boolean);
			const seenParts = new Set<string>();
			for (const x of p.parts) {
				const key = x.part?.trim() || "";
				if (seenParts.has(key)) throw new ToolError(`Part "${key || "(none)"}" is listed twice.`);
				seenParts.add(key);
				if (!Number.isFinite(x.points) || !Number.isFinite(x.max_points) || x.points < 0 || x.max_points < 0) throw new ToolError("points and max_points must be ≥ 0.");
				if (x.points > x.max_points) throw new ToolError(`Part "${key || "(none)"}": points ${x.points} > max_points ${x.max_points}.`);
				if (!x.comment.trim()) throw new ToolError(`Part "${key || "(none)"}": the comment must not be empty.`);
			}
			if (transcription === null && p.parts.some((x) => x.points > 0)) throw new ToolError("Nothing was handed in (transcription null): every part gets 0 points.");

			let examId: string | null = null;
			let number: number | null = null;
			let problemText: string;
			let solution: string | null = null;
			let shownSolution: string | null = null;
			let generated = false;
			let title: string;
			let parts: GradedPart[];
			if (p.exam_id || p.number !== undefined) {
				if (!p.exam_id || p.number === undefined) throw new ToolError("A real problem needs both exam_id and number.");
				if (p.text) throw new ToolError("Give either exam_id + number or text, not both.");
				const exam = await getExam(p.exam_id);
				if (exam.subject_id !== run.subject_id) throw new ToolError("The exam belongs to another subject.");
				if (run.kind === "mock") {
					if (exam.id !== run.exam_id) throw new ToolError("This problem is not part of the mock's exam.");
					if (run.problem_numbers && !run.problem_numbers.includes(p.number)) throw new ToolError(`Problem ${p.number} was not chosen for this mock.`);
				} else if (exam.reserved) throw new ToolError(`Unknown exam ${p.exam_id}.`);
				const exParts = byNumber(await examParts(exam.id)).get(p.number);
				if (!exParts?.length) throw new ToolError(`${examLabel(exam)} has no problem ${p.number}.`);
				const want = new Map(exParts.map((x) => [x.part ?? "", x]));
				const given = new Map(p.parts.map((x) => [x.part?.trim() ?? "", x]));
				const missing = [...want.keys()].filter((k) => !given.has(k));
				const extra = [...given.keys()].filter((k) => !want.has(k));
				if (missing.length || extra.length) {
					throw new ToolError(
						`The parts must match the exam's parts (${[...want.keys()].map((k) => k || "(none)").join(", ")})${missing.length ? `; missing: ${missing.map((k) => k || "(none)").join(", ")}` : ""}${extra.length ? `; unknown: ${extra.map((k) => k || "(none)").join(", ")}` : ""}.`,
					);
				}
				parts = exParts.map((ex) => {
					const g = given.get(ex.part ?? "")!;
					if (ex.points !== null && Number(ex.points) !== g.max_points) {
						throw new ToolError(`Part ${ex.part ?? "(none)"}: max_points must be the exam's ${Number(ex.points)} p (got ${g.max_points}).`);
					}
					return { part: ex.part, exam_problem_id: ex.id, max_points: g.max_points, points: g.points, comment: g.comment.trim() };
				});
				const wp = writtenProblem(exam, exParts);
				examId = exam.id;
				number = p.number;
				problemText = [wp.stem, ...wp.parts.map((x) => `${x.part ? `${x.part}) ` : ""}${x.text}`)].filter(Boolean).join("\n\n");
				shownSolution = officialSolution(exParts);
				title = wp.label;
			} else {
				if (run.kind === "mock") throw new ToolError("A mock grades only the exam's problems: give exam_id + number.");
				if (!p.text?.trim()) throw new ToolError("Give exam_id + number (real problem) or text (generated / free problem).");
				problemText = p.text.trim();
				solution = p.solution?.trim() || null;
				if (run.kind === "tenta_check") {
					if (!solution) throw new ToolError("A generated tenta problem needs its solution (the key you grade against).");
					generated = true;
				}
				shownSolution = solution;
				if (p.parts.length > 1 && p.parts.some((x) => !x.part?.trim())) throw new ToolError("With 2+ parts every part needs a label.");
				parts = p.parts.map((x) => ({ part: x.part?.trim() || null, max_points: x.max_points, points: x.points, comment: x.comment.trim() }));
				title = generated ? "Genererad uppgift" : clip(problemText.split("\n")[0], 80) || "Uppgift";
			}
			const points = parts.reduce((s, x) => s + x.points, 0);
			const maxPoints = parts.reduce((s, x) => s + x.max_points, 0);
			if (!(maxPoints > 0)) throw new ToolError("max_points must sum to > 0.");

			const row = {
				grading_run_id: run.id,
				exam_id: examId,
				problem_number: number,
				problem_text: problemText,
				solution,
				generated,
				item_ids: itemIds,
				transcription,
				parts,
				points,
				max_points: maxPoints,
				feedback: p.feedback.trim(),
				unclear,
			};
			let saved: GradedProblem;
			if (p.regrade_of) {
				const old = await getGradedProblem(p.regrade_of);
				if (old.grading_run_id !== run.id) throw new ToolError(`Graded problem ${old.id} belongs to another run.`);
				if ((old.exam_id ?? null) !== examId || (old.problem_number ?? null) !== number) throw new ToolError(`regrade_of ${old.id} is a different problem.`);
				saved = await updateGradedProblem(old.id, { ...row, regraded_at: new Date().toISOString() });
			} else {
				if (examId) {
					const dup = (await gradedProblemsOfRun(run.id)).find((g) => g.exam_id === examId && g.problem_number === number);
					if (dup) throw new ToolError(`This problem is already graded in this run [${dup.id}]. To change it, call grade_problem with regrade_of "${dup.id}".`);
				}
				saved = await insertGradedProblem(row);
			}
			if (run.status === "finished") await recomputeRunTotals(run.id);
			if (run.kind !== "mock") emitPauseChanged();

			const { items: all } = await loadGraph();
			const details: GradingResultData = {
				graded_id: saved.id,
				run_id: run.id,
				kind: run.kind,
				title,
				points,
				max_points: maxPoints,
				parts: parts.map((x) => ({ part: x.part, points: x.points, max_points: x.max_points, comment: x.comment })),
				feedback: saved.feedback,
				unclear,
				transcription,
				solution: shownSolution,
				generated,
				items: itemIds.map((id) => all.find((i) => i.id === id)?.name ?? id),
				regraded: !!p.regrade_of,
			};
			const next =
				run.kind === "mock"
					? "Grade the next problem; after all, finish_grading with the grade estimate."
					: "Set mastery / difficulties for the tagged items now (attempt_ids = this graded problem id) when the evidence is clear.";
			return ok(
				`${p.regrade_of ? "Regraded" : "Graded"} [${saved.id}] · ${title}: ${fmtP(points)}/${fmtP(maxPoints)} p. The card shows it; don't repeat it. ${next}`,
				details,
			);
		},
	});
}

// ---------- finish_grading ----------

export const finishGrading = defineTool({
	name: "finish_grading",
	label: "Finish grading",
	description:
		"Finish a grading run: sums score and max points, stores the summary (and the grade estimate for a mock) and shows the summary box (tenta check: with Tillbaka till Teachern). Tenta check and mock: every problem must be graded first. The summary is shown to the user; don't repeat it.",
	parameters: Type.Object({
		run_id: Type.String(),
		summary: Type.String({ description: "Swedish Markdown" }),
		grade_estimate: Type.Optional(Type.String({ description: 'Mock: the estimated grade from the course\'s grade limits, e.g. "4 (31/50 p)"' })),
	}),
	async execute(_id, p) {
		const run = await getGradingRun(p.run_id);
		const summary = p.summary.trim();
		if (!summary) throw new ToolError("The summary must not be empty.");
		if (run.kind === "mock" && !p.grade_estimate?.trim()) throw new ToolError("A mock needs a grade_estimate.");
		const graded = await gradedProblemsOfRun(run.id);
		if (run.kind !== "free" && graded.length === 0) throw new ToolError("Nothing is graded yet: grade the problems first.");
		if (run.kind === "mock") {
			const { problems } = await mockProblems(run);
			const missing = problems.map((x) => x.number).filter((n) => !graded.some((g) => g.problem_number === n));
			if (missing.length) throw new ToolError(`Grade every chosen problem first (missing: ${missing.join(", ")}; nothing handed in = transcription null, 0 p).`);
		}
		const totals = await recomputeRunTotals(run.id);
		const elapsed = run.kind === "mock" ? elapsedNow(run) : null;
		await updateGradingRun(run.id, {
			status: "finished",
			finished_at: new Date().toISOString(),
			summary,
			...(run.kind === "mock" ? { grade_estimate: p.grade_estimate!.trim(), elapsed_s: elapsed!, timer_started_at: null } : {}),
		});
		const subject = await runSubjectCode(run);
		let topic: string | null = null;
		if (run.kind === "tenta_check" && run.teaching_run_id) {
			const t = await q<{ topic_id: string }[]>(supabase.from("teaching_runs").select("topic_id").eq("id", run.teaching_run_id), "teaching_runs");
			if (t[0]) topic = (await resolveTopic(t[0].topic_id)).name;
		}
		const details: GradingSummaryData = {
			run_id: run.id,
			kind: run.kind,
			subject,
			topic,
			score: totals.score,
			max_points: totals.max_points,
			grade_estimate: run.kind === "mock" ? p.grade_estimate!.trim() : null,
			elapsed_s: elapsed,
			duration_s: run.kind === "mock" ? run.duration_s : null,
		};
		const head = `**${run.kind === "tenta_check" ? `Tentakontroll · ${topic ?? "?"}` : run.kind === "mock" ? "Provtenta" : "Rättning"} · ${subject} · ${fmtP(totals.score)}/${fmtP(totals.max_points)} p**`;
		return ok(`${head}\n\n${summary}`, details);
	},
});

export const GRADING_TOOLS = [startTentaCheck, getTopicExamProblems, finishGrading];
export const GRADING_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [
	["ask_written", buildAskWritten],
	["show_mock", buildShowMock],
	["start_free_grading", buildStartFreeGrading],
	["grade_problem", buildGradeProblem],
];
