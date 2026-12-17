/**
 * Supabase access for calibration runs, quiz attempts, mastery (item × level) and difficulties (migration 0003).
 * Pure data access. Tools are in mastery/tools.ts; note rendering uses masteryOf/difficultiesOf.
 */
import { type Edge, isUuid, q } from "../graph/store.ts";
import { supabase } from "../supabase.ts";
import { ToolError } from "../tools/util.ts";

export type Level = 1 | 2 | 3;
export const LEVELS: Level[] = [1, 2, 3];
/** Swedish level names (shown to the user). */
export const LEVEL_SV: Record<Level, string> = { 1: "känner till", 2: "förstår", 3: "kan tillämpa" };
/** Frontmatter keys of the levels. */
export const LEVEL_KEY: Record<Level, string> = { 1: "knows", 2: "understands", 3: "applies" };

export interface CalibrationRun {
	id: string;
	subject_id: string;
	topic_id: string;
	status: "active" | "finished";
	summary: string | null;
	started_at: string;
	finished_at: string | null;
}

export interface Attempt {
	id: string;
	run_id: string;
	/** Set instead of run_id for teaching / drill attempts. */
	teaching_run_id?: string | null;
	drill_run_id?: string | null;
	item_id: string;
	level: Level;
	question: string;
	options: string[];
	correct_index: number;
	explanation: string | null;
	answer_index: number | null;
	confidence: number | null;
	correct: boolean | null;
	flagged: boolean;
	flag_comment: string | null;
	/** Thoughtbox text (typed reasoning); null = none. */
	thoughts: string | null;
	asked_at: string;
	answered_at: string;
	answer_ms: number | null;
}

export interface MasteryRow {
	item_id: string;
	level: Level;
	reached: boolean;
	basis: "tested" | "inferred";
	note: string | null;
	run_id: string | null;
	attempt_ids: string[];
	assessed_at: string;
}

export interface Difficulty {
	id: string;
	item_id: string;
	text: string;
	run_id: string | null;
	created_at: string;
	updated_at: string;
	resolved_at: string | null;
}

/** Local (Stockholm) date YYYY-MM-DD of a timestamp. */
export function localDate(ts: string | Date): string {
	return new Date(ts).toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
}

// ---------- runs ----------

export async function getRun(id: string): Promise<CalibrationRun> {
	if (!isUuid(id)) throw new ToolError(`Invalid run id "${id}".`);
	const rows = await q<CalibrationRun[]>(supabase.from("calibration_runs").select("*").eq("id", id.trim()), "calibration_runs");
	if (!rows[0]) throw new ToolError(`Unknown calibration run ${id}.`);
	return rows[0];
}

export async function getActiveRun(id: string): Promise<CalibrationRun> {
	const run = await getRun(id);
	if (run.status !== "active") throw new ToolError(`Calibration run ${run.id} is already finished. Start a new one with start_calibration.`);
	return run;
}

export async function findActiveRun(subjectId: string, topicId: string): Promise<CalibrationRun | undefined> {
	const rows = await q<CalibrationRun[]>(
		supabase.from("calibration_runs").select("*").eq("subject_id", subjectId).eq("topic_id", topicId).eq("status", "active"),
		"calibration_runs",
	);
	return rows[0];
}

/** The active run for (subject, topic), or a new one. */
export async function activeOrNewRun(subjectId: string, topicId: string): Promise<{ run: CalibrationRun; resumed: boolean }> {
	const existing = await findActiveRun(subjectId, topicId);
	if (existing) return { run: existing, resumed: true };
	const { data, error } = await supabase.from("calibration_runs").insert({ subject_id: subjectId, topic_id: topicId }).select("*").single();
	if (error) {
		// Lost a race against the partial unique index: use the run that won.
		const again = await findActiveRun(subjectId, topicId);
		if (again) return { run: again, resumed: true };
		throw new Error(`Supabase (calibration_runs): ${error.message}`);
	}
	return { run: data as CalibrationRun, resumed: false };
}

/** A quiz attempt by id (any run), or undefined. */
export async function findQuizAttempt(id: string): Promise<Attempt | undefined> {
	if (!isUuid(id)) return undefined;
	const rows = await q<Attempt[]>(supabase.from("quiz_attempts").select("*").eq("id", id.trim()), "quiz_attempts");
	return rows[0];
}

export async function attemptsOfRun(runId: string): Promise<Attempt[]> {
	return q<Attempt[]>(supabase.from("quiz_attempts").select("*").eq("run_id", runId).order("answered_at"), "quiz_attempts");
}

// ---------- mastery + difficulties ----------

export async function masteryOf(itemIds: string[]): Promise<MasteryRow[]> {
	if (itemIds.length === 0) return [];
	return q<MasteryRow[]>(supabase.from("item_mastery").select("*").in("item_id", itemIds), "item_mastery");
}

export async function difficultiesOf(itemIds: string[], openOnly = false): Promise<Difficulty[]> {
	if (itemIds.length === 0) return [];
	let sel = supabase.from("item_difficulties").select("*").in("item_id", itemIds);
	if (openOnly) sel = sel.is("resolved_at", null);
	return q<Difficulty[]>(sel.order("created_at"), "item_difficulties");
}

export async function getDifficulty(id: string): Promise<Difficulty> {
	if (!isUuid(id)) throw new ToolError(`Invalid difficulty id "${id}".`);
	const rows = await q<Difficulty[]>(supabase.from("item_difficulties").select("*").eq("id", id.trim()), "item_difficulties");
	if (!rows[0]) throw new ToolError(`Unknown difficulty ${id}.`);
	return rows[0];
}

/** Frontmatter value of one level: yes | inferred | no | untested. */
export function levelValue(row: MasteryRow | undefined): "yes" | "inferred" | "no" | "untested" {
	if (!row) return "untested";
	if (!row.reached) return "no";
	return row.basis === "tested" ? "yes" : "inferred";
}

// ---------- graph helpers ----------

/** All transitive prerequisites of the given items (excluding the items themselves unless reachable). */
export function transitivePrerequisites(edges: Edge[], from: Iterable<string>): Set<string> {
	const next = new Map<string, string[]>();
	for (const e of edges) next.set(e.item_id, [...(next.get(e.item_id) ?? []), e.prerequisite_id]);
	const out = new Set<string>();
	const queue = [...from];
	while (queue.length) {
		const cur = queue.shift()!;
		for (const n of next.get(cur) ?? []) {
			if (!out.has(n)) {
				out.add(n);
				queue.push(n);
			}
		}
	}
	return out;
}
