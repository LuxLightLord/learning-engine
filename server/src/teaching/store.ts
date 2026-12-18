/**
 * Supabase access for teaching runs, notes, topic progress, exercises and exercise attempts
 * (migration 0004). Pure data access; tools are in teaching/tools.ts.
 */
import { isUuid, q } from "../graph/store.ts";
import { type CalibrationRun, getRun as getCalibrationRun } from "../mastery/store.ts";
import { emitGraphChanged } from "../events.ts";
import { supabase } from "../supabase.ts";
import { ToolError } from "../tools/util.ts";
import type { AnswerSpec } from "../sympy/checker.ts";
import type { DrillDifficulty } from "../protocol.ts";
import { findGradingRun, type GradingRun } from "../grading/store.ts";

export type PlanStatus = "pending" | "active" | "done" | "skipped";
export interface PlanEntry {
	item_id: string;
	status: PlanStatus;
}

export interface TeachingRun {
	id: string;
	subject_id: string;
	topic_id: string;
	status: "active" | "finished";
	plan: PlanEntry[];
	outcome: "done" | "stopped" | null;
	summary: string | null;
	started_at: string;
	updated_at: string;
	finished_at: string | null;
}

export interface TeachingNote {
	id: string;
	run_id: string;
	item_id: string | null;
	kind: "note" | "item_summary";
	text: string;
	created_at: string;
}

export interface Exercise {
	id: string;
	item_id: string;
	teaching_run_id: string | null;
	drill_run_id: string | null;
	exam_problem_id: string | null;
	difficulty: DrillDifficulty | null;
	problem: string;
	/** 1+ answer parts (migration 0009). */
	answer_parts: AnswerPartKey[];
	solution: string;
	created_at: string;
}

/** One answer part of an exercise: label (null for a single part), key, key as shown to the user. */
export interface AnswerPartKey {
	label: string | null;
	spec: AnswerSpec;
	display: string;
}

/** One part of an exercise attempt. answer null = left empty ("vet inte" for that part). */
export interface AttemptPart {
	answer: string | null;
	correct: boolean | null;
	checked_by: "sympy" | "ai" | null;
	note: string | null;
}

export interface ExerciseAttempt {
	id: string;
	exercise_id: string;
	teaching_run_id: string | null;
	drill_run_id: string | null;
	answer: string | null;
	confidence: number | null;
	correct: boolean | null;
	checked_by: "sympy" | "ai" | null;
	check_note: string | null;
	/** Per-part answers/results; null = whole-card "Vet inte". The columns above are the summary. */
	parts: AttemptPart[] | null;
	/** Thoughtbox text (spoken or typed reasoning); null = none. */
	thoughts: string | null;
	asked_at: string;
	answered_at: string;
	answer_ms: number | null;
}

// ---------- teaching runs ----------

export async function findTeachingRun(id: string): Promise<TeachingRun | undefined> {
	if (!isUuid(id)) return undefined;
	const rows = await q<TeachingRun[]>(supabase.from("teaching_runs").select("*").eq("id", id.trim()), "teaching_runs");
	return rows[0];
}

export async function getTeachingRun(id: string): Promise<TeachingRun> {
	if (!isUuid(id)) throw new ToolError(`Invalid run id "${id}".`);
	const run = await findTeachingRun(id);
	if (!run) throw new ToolError(`Unknown teaching run ${id}.`);
	return run;
}

export async function getActiveTeachingRun(id: string): Promise<TeachingRun> {
	const run = await getTeachingRun(id);
	if (run.status !== "active") throw new ToolError(`Teaching run ${run.id} is already finished. Start a new one with start_teaching.`);
	return run;
}

export async function findActiveTeachingRun(subjectId: string, topicId: string): Promise<TeachingRun | undefined> {
	const rows = await q<TeachingRun[]>(
		supabase.from("teaching_runs").select("*").eq("subject_id", subjectId).eq("topic_id", topicId).eq("status", "active"),
		"teaching_runs",
	);
	return rows[0];
}

/** The active teaching run for (subject, topic), or a new one. */
export async function activeOrNewTeachingRun(subjectId: string, topicId: string): Promise<{ run: TeachingRun; resumed: boolean }> {
	const existing = await findActiveTeachingRun(subjectId, topicId);
	if (existing) return { run: existing, resumed: true };
	const { data, error } = await supabase.from("teaching_runs").insert({ subject_id: subjectId, topic_id: topicId }).select("*").single();
	if (error) {
		// Lost a race against the partial unique index: use the run that won.
		const again = await findActiveTeachingRun(subjectId, topicId);
		if (again) return { run: again, resumed: true };
		throw new Error(`Supabase (teaching_runs): ${error.message}`);
	}
	emitGraphChanged();
	return { run: data as TeachingRun, resumed: false };
}

export async function updateTeachingRun(id: string, patch: Partial<Omit<TeachingRun, "id">>): Promise<void> {
	await q(supabase.from("teaching_runs").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id), "teaching_runs");
	emitGraphChanged();
}

/** Latest finished teaching run of (subject, topic) other than `exceptId`. */
export async function previousFinishedTeachingRun(subjectId: string, topicId: string, exceptId?: string): Promise<TeachingRun | undefined> {
	let sel = supabase
		.from("teaching_runs")
		.select("*")
		.eq("subject_id", subjectId)
		.eq("topic_id", topicId)
		.eq("status", "finished")
		.order("finished_at", { ascending: false })
		.limit(2);
	if (exceptId) sel = sel.neq("id", exceptId);
	const rows = await q<TeachingRun[]>(sel, "teaching_runs");
	return rows[0];
}

/** Latest finished calibration of (subject, topic). */
export async function latestFinishedCalibration(subjectId: string, topicId: string): Promise<CalibrationRun | undefined> {
	const rows = await q<CalibrationRun[]>(
		supabase
			.from("calibration_runs")
			.select("*")
			.eq("subject_id", subjectId)
			.eq("topic_id", topicId)
			.eq("status", "finished")
			.order("finished_at", { ascending: false })
			.limit(1),
		"calibration_runs",
	);
	return rows[0];
}

/** First plan entry that is neither done nor skipped becomes "active"; the others pending. */
export function normalizePlan(plan: PlanEntry[]): PlanEntry[] {
	let activeSet = false;
	return plan.map((e) => {
		if (e.status === "done" || e.status === "skipped") return e;
		if (!activeSet) {
			activeSet = true;
			return { ...e, status: "active" as const };
		}
		return { ...e, status: "pending" as const };
	});
}

// ---------- notes ----------

export async function notesOfRun(runId: string): Promise<TeachingNote[]> {
	return q<TeachingNote[]>(supabase.from("teaching_notes").select("*").eq("run_id", runId).order("created_at"), "teaching_notes");
}

export async function addTeachingNote(runId: string, kind: TeachingNote["kind"], text: string, itemId: string | null): Promise<TeachingNote> {
	return q<TeachingNote>(
		supabase.from("teaching_notes").insert({ run_id: runId, kind, text, item_id: itemId }).select("*").single(),
		"teaching_notes",
	);
}

// ---------- topic progress ----------

export async function setTopicDone(subjectId: string, topicId: string, done: boolean, runId: string | null): Promise<void> {
	await q(
		supabase.from("topic_progress").upsert(
			{ subject_id: subjectId, topic_id: topicId, done, done_at: done ? new Date().toISOString() : null, run_id: done ? runId : null },
			{ onConflict: "subject_id,topic_id" },
		),
		"topic_progress",
	);
	emitGraphChanged();
}

// ---------- drill runs (migration 0010; Archive/drill-mode.md) ----------

/** A light drill run: the drilled items, the start level and the time. Always "active" (no status). */
export interface DrillRun {
	id: string;
	subject_id: string;
	item_ids: string[];
	/** Start level; the level per card is stored on the card. */
	difficulty: DrillDifficulty;
	/** Set when the drill was started from the Teacher's item-done box (migration 0011). */
	teaching_run_id: string | null;
	started_at: string;
}

export const DRILL_DIFFICULTIES: DrillDifficulty[] = ["easy", "medium", "hard", "exam"];
/** Swedish level names (UI, prompts, tool parameters). */
export const DIFFICULTY_SV: Record<DrillDifficulty, string> = { easy: "Lätt", medium: "Medium", hard: "Svår", exam: "Tenta" };
export const DIFFICULTY_SV_VALUES = DRILL_DIFFICULTIES.map((d) => DIFFICULTY_SV[d]);

export function difficultyFromSv(sv: string): DrillDifficulty {
	const d = DRILL_DIFFICULTIES.find((x) => DIFFICULTY_SV[x].toLowerCase() === sv.trim().toLowerCase());
	if (!d) throw new ToolError(`Unknown difficulty "${sv}" (use ${DIFFICULTY_SV_VALUES.join(", ")}).`);
	return d;
}

/** A card's difficulty: required for drill runs, rejected for the other runs. */
export function cardDifficulty(r: AnyRun, sv: string | undefined): DrillDifficulty | null {
	if (r.kind === "drill") {
		if (!sv) throw new ToolError(`difficulty is required in a drill run (${DIFFICULTY_SV_VALUES.join(", ")}): the level in the latest "Nästa uppgift · nivå: …" line, else the start level.`);
		return difficultyFromSv(sv);
	}
	if (sv) throw new ToolError("difficulty is only for drill runs; leave it out.");
	return null;
}

export async function findDrillRun(id: string): Promise<DrillRun | undefined> {
	if (!isUuid(id)) return undefined;
	const rows = await q<DrillRun[]>(supabase.from("drill_runs").select("*").eq("id", id.trim()), "drill_runs");
	return rows[0];
}

export async function getDrillRun(id: string): Promise<DrillRun> {
	if (!isUuid(id)) throw new ToolError(`Invalid run id "${id}".`);
	const run = await findDrillRun(id);
	if (!run) throw new ToolError(`Unknown drill run ${id}.`);
	return run;
}

export async function createDrillRun(subjectId: string, itemIds: string[], difficulty: DrillDifficulty, teachingRunId?: string): Promise<DrillRun> {
	return q<DrillRun>(
		supabase
			.from("drill_runs")
			.insert({ subject_id: subjectId, item_ids: itemIds, difficulty, ...(teachingRunId ? { teaching_run_id: teachingRunId } : {}) })
			.select("*")
			.single(),
		"drill_runs",
	);
}

/** Card counts of one level in a drill run. vet inte = whole card left unanswered ("Vet inte"). */
export interface DrillLevelCount {
	difficulty: DrillDifficulty | null;
	cards: number;
	right: number;
	partial: number;
	wrong: number;
	dontknow: number;
}

/** The drill runs linked to a teaching run (oldest first), with card counts per level (MCQ + exercise). */
export async function drillsOfTeachingRun(runId: string): Promise<{ run: DrillRun; levels: DrillLevelCount[] }[]> {
	const runs = await q<DrillRun[]>(supabase.from("drill_runs").select("*").eq("teaching_run_id", runId).order("started_at"), "drill_runs");
	if (runs.length === 0) return [];
	const ids = runs.map((r) => r.id);
	const [quiz, exercise] = await Promise.all([
		q<{ drill_run_id: string; difficulty: DrillDifficulty | null; answer_index: number | null; correct: boolean | null }[]>(
			supabase.from("quiz_attempts").select("drill_run_id, difficulty, answer_index, correct").in("drill_run_id", ids),
			"quiz_attempts",
		),
		q<{ drill_run_id: string; answer: string | null; correct: boolean | null; parts: AttemptPart[] | null; exercises: { difficulty: DrillDifficulty | null } | null }[]>(
			supabase.from("exercise_attempts").select("drill_run_id, answer, correct, parts, exercises(difficulty)").in("drill_run_id", ids) as any,
			"exercise_attempts",
		),
	]);
	type Outcome = "right" | "partial" | "wrong" | "dontknow" | null;
	const cards: { run: string; difficulty: DrillDifficulty | null; outcome: Outcome }[] = [
		...quiz.map((a) => ({
			run: a.drill_run_id,
			difficulty: a.difficulty,
			outcome: (a.answer_index === null ? "dontknow" : a.correct ? "right" : "wrong") as Outcome,
		})),
		...exercise.map((a) => {
			let outcome: Outcome;
			if (a.answer === null) outcome = "dontknow";
			else if (a.correct === null) outcome = null; // not judged yet
			else if (a.correct) outcome = "right";
			else outcome = (a.parts ?? []).some((p) => p.answer !== null && p.correct === true) ? "partial" : "wrong";
			return { run: a.drill_run_id, difficulty: a.exercises?.difficulty ?? null, outcome };
		}),
	];
	return runs.map((run) => {
		const levels: DrillLevelCount[] = [];
		for (const c of cards.filter((x) => x.run === run.id)) {
			let l = levels.find((x) => x.difficulty === c.difficulty);
			if (!l) levels.push((l = { difficulty: c.difficulty, cards: 0, right: 0, partial: 0, wrong: 0, dontknow: 0 }));
			l.cards++;
			if (c.outcome) l[c.outcome]++;
		}
		const order = (d: DrillDifficulty | null) => (d ? DRILL_DIFFICULTIES.indexOf(d) : 99);
		levels.sort((a, b) => order(a.difficulty) - order(b.difficulty));
		return { run, levels };
	});
}

// ---------- calibration, teaching, drill OR grading run (shared tools: ask_mcq, ask_exercise, set_mastery, difficulties) ----------

export type AnyRun =
	| { kind: "calibration"; run: CalibrationRun }
	| { kind: "teaching"; run: TeachingRun }
	| { kind: "drill"; run: DrillRun }
	| { kind: "grading"; run: GradingRun };

/** Look up a run id among calibration, teaching, drill and grading runs. */
export async function getAnyRun(id: string): Promise<AnyRun> {
	if (!isUuid(id)) throw new ToolError(`Invalid run id "${id}".`);
	const t = await findTeachingRun(id);
	if (t) return { kind: "teaching", run: t };
	const d = await findDrillRun(id);
	if (d) return { kind: "drill", run: d };
	const g = await findGradingRun(id);
	if (g) return { kind: "grading", run: g };
	return { kind: "calibration", run: await getCalibrationRun(id) };
}

/**
 * A drill run is always active (it has no status). A grading run is always usable too: mastery and
 * difficulties may follow a regrade after finish_grading (Archive/grader.md).
 */
export async function getAnyActiveRun(id: string): Promise<AnyRun> {
	const r = await getAnyRun(id);
	if (r.kind === "drill" || r.kind === "grading") return r;
	if (r.run.status !== "active") {
		const how = r.kind === "teaching" ? "start_teaching" : "start_calibration";
		throw new ToolError(`${r.kind === "teaching" ? "Teaching" : "Calibration"} run ${r.run.id} is already finished. Start a new one with ${how}.`);
	}
	return r;
}

/** Column values linking a mastery or difficulty row to its run (every link column, so an upsert resets the others). */
export function runColumns(r: AnyRun): { run_id: string | null; teaching_run_id: string | null; drill_run_id: string | null; grading_run_id: string | null } {
	return {
		run_id: r.kind === "calibration" ? r.run.id : null,
		teaching_run_id: r.kind === "teaching" ? r.run.id : null,
		drill_run_id: r.kind === "drill" ? r.run.id : null,
		grading_run_id: r.kind === "grading" ? r.run.id : null,
	};
}

/** Column values linking a quiz attempt to its run (quiz attempts have no grading link; ask_mcq rejects grading runs). */
export function attemptRunColumns(r: AnyRun): { run_id: string | null; teaching_run_id: string | null; drill_run_id: string | null } {
	const { grading_run_id: _g, ...cols } = runColumns(r);
	return cols;
}

// ---------- exercises ----------

/** An exercise attempt by id (with its exercise), or undefined. */
export async function findExerciseAttempt(id: string): Promise<(ExerciseAttempt & { exercises: Exercise }) | undefined> {
	if (!isUuid(id)) return undefined;
	const rows = await q<(ExerciseAttempt & { exercises: Exercise })[]>(
		supabase.from("exercise_attempts").select("*, exercises(*)").eq("id", id.trim()) as any,
		"exercise_attempts",
	);
	return rows[0];
}

export async function getExerciseAttempt(id: string): Promise<ExerciseAttempt & { exercises: Exercise }> {
	if (!isUuid(id)) throw new ToolError(`Invalid attempt id "${id}".`);
	const a = await findExerciseAttempt(id);
	if (!a) throw new ToolError(`Unknown exercise attempt ${id}.`);
	return a;
}

/** Exercise attempts of a run (with their exercise). */
export async function exerciseAttemptsOfRun(runId: string): Promise<(ExerciseAttempt & { exercises: Exercise })[]> {
	return q(
		supabase.from("exercise_attempts").select("*, exercises(*)").eq("teaching_run_id", runId).order("answered_at") as any,
		"exercise_attempts",
	);
}
