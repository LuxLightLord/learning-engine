/**
 * Supabase access for the Grader (migration 0012, Archive/grader.md): grading runs (tenta check, mock exam,
 * free grading), graded problems, the mock timer, the Provtenta panel and "seen"/"used" lookups. Tools are
 * in grading/tools.ts.
 */
import { getSubject, getSubjectById, isUuid, loadGraph, q } from "../graph/store.ts";
import type { MockPanelData, MockState, WrittenProblem } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import { ToolError } from "../tools/util.ts";

export type GradingKind = "tenta_check" | "mock" | "free" | "card";
export type GradingStatus = "active" | "writing" | "submitted" | "finished";

export interface GradingRun {
	id: string;
	subject_id: string;
	kind: GradingKind;
	teaching_run_id: string | null;
	exam_id: string | null;
	/** Mock subset; null = the whole exam. */
	problem_numbers: number[] | null;
	duration_s: number | null;
	elapsed_s: number;
	timer_started_at: string | null;
	writing_ended_at: string | null;
	status: GradingStatus;
	score: number | null;
	max_points: number | null;
	grade_estimate: string | null;
	summary: string | null;
	started_at: string;
	finished_at: string | null;
}

/** One graded part. exam_problem_id: the exam part (real problems). */
export interface GradedPart {
	part: string | null;
	exam_problem_id?: string;
	max_points: number;
	points: number;
	comment: string;
}

export interface GradedProblem {
	id: string;
	grading_run_id: string;
	exam_id: string | null;
	problem_number: number | null;
	problem_text: string;
	solution: string | null;
	generated: boolean;
	item_ids: string[];
	transcription: string | null;
	parts: GradedPart[];
	points: number;
	max_points: number;
	feedback: string | null;
	unclear: string[];
	graded_at: string;
	regraded_at: string | null;
}

/** An exam part row with its exam and tagged items. */
export interface ExamPartRow {
	id: string;
	exam_id: string;
	number: number;
	part: string | null;
	points: number | null;
	stem_sv: string | null;
	text_sv: string;
	text_original: string | null;
	answer_sv: string | null;
	solution_sv: string | null;
	page: number | null;
	has_figure: boolean;
	problem_items: { item_id: string }[];
}

export interface ExamRow {
	id: string;
	subject_id: string;
	document_id: string;
	label: string | null;
	date: string | null;
	total_points: number | null;
	reserved: boolean;
}

const num = (x: unknown): number => Number(x ?? 0);

// ---------- runs ----------

/** Numeric columns come back as strings from PostgREST for `numeric`; normalize. */
function normRun(r: GradingRun): GradingRun {
	return { ...r, score: r.score === null ? null : num(r.score), max_points: r.max_points === null ? null : num(r.max_points) };
}

export async function findGradingRun(id: string): Promise<GradingRun | undefined> {
	if (!isUuid(id)) return undefined;
	const rows = await q<GradingRun[]>(supabase.from("grading_runs").select("*").eq("id", id.trim()), "grading_runs");
	return rows[0] ? normRun(rows[0]) : undefined;
}

export async function getGradingRun(id: string): Promise<GradingRun> {
	if (!isUuid(id)) throw new ToolError(`Invalid run id "${id}".`);
	const run = await findGradingRun(id);
	if (!run) throw new ToolError(`Unknown grading run ${id}.`);
	return run;
}

export async function createGradingRun(row: Partial<Omit<GradingRun, "id">> & { subject_id: string; kind: GradingKind }): Promise<GradingRun> {
	return normRun(await q<GradingRun>(supabase.from("grading_runs").insert(row).select("*").single(), "grading_runs"));
}

export async function updateGradingRun(id: string, patch: Partial<Omit<GradingRun, "id">>): Promise<void> {
	await q(supabase.from("grading_runs").update(patch).eq("id", id), "grading_runs");
}

/** The unfinished tenta check of a teaching run (reused by start_tenta_check). */
export async function activeTentaCheck(teachingRunId: string): Promise<GradingRun | undefined> {
	const rows = await q<GradingRun[]>(
		supabase
			.from("grading_runs")
			.select("*")
			.eq("teaching_run_id", teachingRunId)
			.eq("kind", "tenta_check")
			.neq("status", "finished")
			.order("started_at", { ascending: false })
			.limit(1),
		"grading_runs",
	);
	return rows[0] ? normRun(rows[0]) : undefined;
}

/** The latest finished tenta check of a teaching run. */
export async function latestFinishedTentaCheck(teachingRunId: string): Promise<GradingRun | undefined> {
	const rows = await q<GradingRun[]>(
		supabase
			.from("grading_runs")
			.select("*")
			.eq("teaching_run_id", teachingRunId)
			.eq("kind", "tenta_check")
			.eq("status", "finished")
			.order("finished_at", { ascending: false })
			.limit(1),
		"grading_runs",
	);
	return rows[0] ? normRun(rows[0]) : undefined;
}

function normProblem(p: GradedProblem): GradedProblem {
	return {
		...p,
		points: num(p.points),
		max_points: num(p.max_points),
		parts: (p.parts ?? []).map((x) => ({ ...x, points: num(x.points), max_points: num(x.max_points) })),
		unclear: Array.isArray(p.unclear) ? p.unclear : [],
	};
}

export async function gradedProblemsOfRun(runId: string): Promise<GradedProblem[]> {
	const rows = await q<GradedProblem[]>(
		supabase.from("graded_problems").select("*").eq("grading_run_id", runId).order("graded_at"),
		"graded_problems",
	);
	return rows.map(normProblem);
}

export async function getGradedProblem(id: string): Promise<GradedProblem> {
	if (!isUuid(id)) throw new ToolError(`Invalid graded problem id "${id}".`);
	const rows = await q<GradedProblem[]>(supabase.from("graded_problems").select("*").eq("id", id.trim()), "graded_problems");
	if (!rows[0]) throw new ToolError(`Unknown graded problem ${id}.`);
	return normProblem(rows[0]);
}

export async function insertGradedProblem(row: Omit<GradedProblem, "id" | "graded_at" | "regraded_at">): Promise<GradedProblem> {
	return normProblem(await q<GradedProblem>(supabase.from("graded_problems").insert(row).select("*").single(), "graded_problems"));
}

export async function updateGradedProblem(id: string, patch: Partial<Omit<GradedProblem, "id">>): Promise<GradedProblem> {
	return normProblem(
		await q<GradedProblem>(supabase.from("graded_problems").update(patch).eq("id", id).select("*").single(), "graded_problems"),
	);
}

/** Sum the run's graded problems into score / max_points (stored). */
export async function recomputeRunTotals(runId: string): Promise<{ score: number; max_points: number; count: number }> {
	const ps = await gradedProblemsOfRun(runId);
	const score = ps.reduce((s, p) => s + p.points, 0);
	const max_points = ps.reduce((s, p) => s + p.max_points, 0);
	await updateGradingRun(runId, { score, max_points });
	return { score, max_points, count: ps.length };
}

/** Close free grading runs (a new chat started, or a new free run): totals + finished. */
export async function finishFreeRuns(ids: string[]): Promise<void> {
	for (const id of ids) {
		const run = await findGradingRun(id);
		if (!run || run.kind !== "free" || run.status === "finished") continue;
		await recomputeRunTotals(id);
		await updateGradingRun(id, { status: "finished", finished_at: new Date().toISOString() });
	}
}

/** All active free runs (start_free_grading closes them before opening a new one). */
export async function activeFreeRunIds(): Promise<string[]> {
	const rows = await q<{ id: string }[]>(
		supabase.from("grading_runs").select("id").eq("kind", "free").neq("status", "finished"),
		"grading_runs",
	);
	return rows.map((r) => r.id);
}

// ---------- exams ----------

export async function getExam(id: string): Promise<ExamRow> {
	if (!isUuid(id)) throw new ToolError(`Invalid exam id "${id}".`);
	const rows = await q<ExamRow[]>(
		supabase.from("exams").select("id, subject_id, document_id, label, date, total_points, reserved").eq("id", id.trim()),
		"exams",
	);
	if (!rows[0]) throw new ToolError(`Unknown exam ${id}.`);
	return rows[0];
}

/** All parts of an exam (with tagged items), sorted by number and part. */
export async function examParts(examId: string): Promise<ExamPartRow[]> {
	const rows = await q<ExamPartRow[]>(
		supabase
			.from("exam_problems")
			.select("id, exam_id, number, part, points, stem_sv, text_sv, text_original, answer_sv, solution_sv, page, has_figure, problem_items(item_id)")
			.eq("exam_id", examId) as any,
		"exam_problems",
	);
	return rows.sort((a, b) => a.number - b.number || (a.part ?? "").localeCompare(b.part ?? ""));
}

export const examLabel = (e: { label: string | null; date: string | null }) => e.label ?? (e.date ? `Tenta ${e.date}` : "Tenta");

/** A real problem (all parts of one number) as shown on a card. */
export function writtenProblem(exam: ExamRow, parts: ExamPartRow[]): WrittenProblem {
	const first = parts[0]!;
	const fig = parts.find((p) => p.has_figure && p.page !== null);
	return {
		exam_id: exam.id,
		number: first.number,
		label: `${examLabel(exam)} · uppgift ${first.number}`,
		stem: parts.find((p) => p.stem_sv)?.stem_sv ?? null,
		parts: parts.map((p) => ({ part: p.part, points: p.points === null ? null : num(p.points), text: p.text_sv, text_original: p.text_original })),
		points: parts.reduce((s, p) => s + num(p.points), 0),
		generated: false,
		figure: fig ? { exam_id: exam.id, page: fig.page! } : null,
	};
}

/** Group parts by problem number. */
export function byNumber(parts: ExamPartRow[]): Map<number, ExamPartRow[]> {
	const m = new Map<number, ExamPartRow[]>();
	for (const p of parts) m.set(p.number, [...(m.get(p.number) ?? []), p]);
	return m;
}

/** Exam part ids whose problem was already graded (any grading run): they count as seen. */
export async function gradedExamPartIds(parts: { id: string; exam_id: string; number: number }[]): Promise<Set<string>> {
	if (parts.length === 0) return new Set();
	const examIds = [...new Set(parts.map((p) => p.exam_id))];
	const rows = await q<{ exam_id: string; problem_number: number | null }[]>(
		supabase.from("graded_problems").select("exam_id, problem_number").in("exam_id", examIds),
		"graded_problems",
	);
	const graded = new Set(rows.map((r) => `${r.exam_id}#${r.problem_number}`));
	return new Set(parts.filter((p) => graded.has(`${p.exam_id}#${p.number}`)).map((p) => p.id));
}

// ---------- mock exams ----------

/** Exam length from exam_info.format: "4 timmar", "4,5 timmar", "3 h", "240 minuter". undefined = can't tell. */
export function examLengthSeconds(format: string | undefined | null): number | undefined {
	if (!format) return undefined;
	const h = /(\d+(?:[.,]\d+)?)\s*(?:timmar|timme|tim|h\b|hours?)/i.exec(format);
	if (h) return Math.round(Number(h[1]!.replace(",", ".")) * 3600);
	const m = /(\d+)\s*(?:minuter|min\b)/i.exec(format);
	if (m) return Number(m[1]) * 60;
	return undefined;
}

/** The mock's live timer state (server time as now). */
export function mockState(run: GradingRun): MockState {
	return {
		id: run.id,
		status: run.status,
		duration_s: run.duration_s ?? 0,
		elapsed_s: run.elapsed_s,
		timer_started_at: run.timer_started_at,
		writing_ended_at: run.writing_ended_at,
		now: new Date().toISOString(),
	};
}

/** Seconds written so far (the running stretch included). */
export function elapsedNow(run: GradingRun): number {
	const running = run.timer_started_at ? Math.max(0, Math.round((Date.now() - new Date(run.timer_started_at).getTime()) / 1000)) : 0;
	return run.elapsed_s + running;
}

export async function getMockRun(id: string): Promise<GradingRun> {
	const run = await getGradingRun(id);
	if (run.kind !== "mock") throw new ToolError(`Grading run ${run.id} is not a mock exam.`);
	return run;
}

/**
 * Timer actions (POST /api/mock/:id/timer): start, pause, end (= "Avsluta skrivningen": the timer stops and
 * the upload phase begins). Only while writing.
 */
export async function mockTimer(id: string, action: "start" | "pause" | "end"): Promise<MockState> {
	const run = await getMockRun(id);
	if (run.status !== "writing") throw new ToolError("The mock is no longer in the writing phase.");
	if (run.writing_ended_at && action !== "end") throw new ToolError("Skrivningen är redan avslutad.");
	const now = new Date();
	const patch: Partial<GradingRun> = {};
	if (action === "start") {
		if (!run.timer_started_at) patch.timer_started_at = now.toISOString();
	} else {
		if (run.timer_started_at) {
			patch.elapsed_s = elapsedNow(run);
			patch.timer_started_at = null;
		}
		if (action === "end" && !run.writing_ended_at) patch.writing_ended_at = now.toISOString();
	}
	if (Object.keys(patch).length) await updateGradingRun(run.id, patch);
	return mockState({ ...run, ...patch });
}

/** The chosen problems of a mock: the exam's problems filtered by problem_numbers (null = all). */
export async function mockProblems(run: GradingRun): Promise<{ exam: ExamRow; problems: { number: number; parts: ExamPartRow[] }[] }> {
	if (!run.exam_id) throw new ToolError(`Mock ${run.id} has no exam.`);
	const exam = await getExam(run.exam_id);
	const groups = byNumber(await examParts(exam.id));
	const numbers = run.problem_numbers ?? [...groups.keys()];
	const problems = [...groups.entries()]
		.filter(([n]) => numbers.includes(n))
		.sort((a, b) => a[0] - b[0])
		.map(([number, parts]) => ({ number, parts }));
	return { exam, problems };
}

/** Course items of a subject (subject_items, any role). */
async function subjectItemIds(subjectId: string): Promise<Set<string>> {
	const rows = await q<{ item_id: string }[]>(supabase.from("subject_items").select("item_id").eq("subject_id", subjectId), "subject_items");
	return new Set(rows.map((r) => r.item_id));
}

/** GET /api/mock?subject=: reserved exams with their problems, earlier mock results and the mocks. */
export async function mockPanel(subjectCode: string): Promise<MockPanelData> {
	const subject = await getSubject(subjectCode);
	const exams = await q<(ExamRow & { exam_problems: ExamPartRow[] })[]>(
		supabase
			.from("exams")
			.select("id, subject_id, document_id, label, date, total_points, reserved, exam_problems(id, exam_id, number, part, points, problem_items(item_id))")
			.eq("subject_id", subject.id)
			.eq("reserved", true) as any,
		"exams",
	);
	const [courseItems, { items }, graded, runs] = await Promise.all([
		subjectItemIds(subject.id),
		loadGraph(),
		exams.length
			? q<{ exam_id: string; problem_number: number | null; points: number; max_points: number; graded_at: string; grading_runs: { kind: string } | null }[]>(
					supabase
						.from("graded_problems")
						.select("exam_id, problem_number, points, max_points, graded_at, grading_runs!inner(kind)")
						.in(
							"exam_id",
							exams.map((e) => e.id),
						)
						.eq("grading_runs.kind", "mock") as any,
					"graded_problems",
				)
			: Promise.resolve([]),
		q<GradingRun[]>(
			supabase.from("grading_runs").select("*").eq("subject_id", subject.id).eq("kind", "mock").order("started_at", { ascending: false }),
			"grading_runs",
		),
	]);
	const itemName = (id: string) => items.find((i) => i.id === id)?.name ?? id;
	const labelOf = new Map(exams.map((e) => [e.id, examLabel(e)]));
	exams.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
	return {
		subject: subject.code,
		exam_length_s: examLengthSeconds(subject.exam_info?.format) ?? null,
		exams: exams.map((e) => {
			const groups = byNumber(e.exam_problems ?? []);
			const problems = [...groups.entries()]
				.sort((a, b) => a[0] - b[0])
				.map(([number, parts]) => {
					const ids = [...new Set(parts.flatMap((p) => p.problem_items.map((t) => t.item_id)))];
					return {
						number,
						points: parts.reduce((s, p) => s + num(p.points), 0),
						items: ids.map(itemName),
						outside: !ids.some((id) => courseItems.has(id)),
						done: graded
							.filter((g) => g.exam_id === e.id && g.problem_number === number)
							.map((g) => ({ points: num(g.points), max_points: num(g.max_points), date: g.graded_at })),
					};
				});
			return {
				id: e.id,
				label: examLabel(e),
				date: e.date,
				total_points: e.total_points !== null ? num(e.total_points) : problems.reduce((s, p) => s + p.points, 0),
				problems,
			};
		}),
		mocks: runs.map(normRun).map((r) => ({
			id: r.id,
			exam_label: (r.exam_id && labelOf.get(r.exam_id)) || "?",
			status: r.status,
			problem_numbers: r.problem_numbers,
			started_at: r.started_at,
			finished_at: r.finished_at,
			score: r.score,
			max_points: r.max_points,
			grade_estimate: r.grade_estimate,
		})),
	};
}

/**
 * POST /api/mock: a new mock run (status writing, timer not started). duration = exam length × chosen/total
 * points (rounded to whole minutes).
 */
export async function createMock(input: { subject: string; exam_id: string; problem_numbers: number[] | null; exam_length_s: number }): Promise<GradingRun> {
	const subject = await getSubject(input.subject);
	const exam = await getExam(input.exam_id);
	if (exam.subject_id !== subject.id) throw new ToolError("The exam belongs to another subject.");
	if (!exam.reserved) throw new ToolError("Provtentor görs bara på reserverade tentor.");
	if (!Number.isFinite(input.exam_length_s) || input.exam_length_s <= 0) throw new ToolError("The exam length must be > 0.");
	const groups = byNumber(await examParts(exam.id));
	const all = [...groups.keys()].sort((a, b) => a - b);
	let numbers = input.problem_numbers;
	if (numbers !== null) {
		numbers = [...new Set(numbers)].sort((a, b) => a - b);
		if (numbers.length === 0) throw new ToolError("Pick at least one problem.");
		const bad = numbers.filter((n) => !groups.has(n));
		if (bad.length) throw new ToolError(`Unknown problems: ${bad.join(", ")}.`);
		if (numbers.length === all.length) numbers = null;
	}
	const pts = (n: number) => (groups.get(n) ?? []).reduce((s, p) => s + num(p.points), 0);
	const chosen = (numbers ?? all).reduce((s, n) => s + pts(n), 0);
	const total = exam.total_points !== null ? num(exam.total_points) : all.reduce((s, n) => s + pts(n), 0);
	const share = total > 0 && chosen > 0 ? Math.min(1, chosen / total) : (numbers ?? all).length / all.length;
	const duration = Math.max(60, Math.round((input.exam_length_s * share) / 60) * 60);
	return createGradingRun({ subject_id: subject.id, kind: "mock", exam_id: exam.id, problem_numbers: numbers, duration_s: duration, status: "writing" });
}

/** Subject code of a run (labels). */
export async function runSubjectCode(run: GradingRun): Promise<string> {
	return (await getSubjectById(run.subject_id)).code;
}
