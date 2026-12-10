/**
 * Drill mode (Plans/drill-mode.md): start_drill creates a light drill run for the items the user picked
 * and returns what the Driller needs to aim its cards. The cards themselves are ask_mcq / ask_exercise
 * with a difficulty; mastery and difficulties use the shared tools with the drill run id.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { graphStructure } from "../graph/course.ts";
import { type Item, q, resolveItem, resolveTopic, unreservedExamParts } from "../graph/store.ts";
import { fmtLevel, levelLabel } from "../mastery/tools.ts";
import { difficultiesOf, type Level, LEVELS, localDate, masteryOf } from "../mastery/store.ts";
import { supabase } from "../supabase.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { KIND_SV } from "../vault/knowledge.ts";
import { type AttemptPart, createDrillRun, DIFFICULTY_SV, DIFFICULTY_SV_VALUES, difficultyFromSv, getTeachingRun, notesOfRun } from "./store.ts";

/** Recent attempts listed per item (across all runs). */
const RECENT = 10;

const clip = (s: string | null | undefined, max: number) => {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

type QuizRow = {
	answered_at: string;
	level: number;
	question: string;
	answer_index: number | null;
	correct: boolean | null;
	flagged: boolean;
	difficulty: string | null;
};
type ExerciseRow = {
	answered_at: string;
	answer: string | null;
	correct: boolean | null;
	parts: AttemptPart[] | null;
	exercises: { item_id: string; problem: string; difficulty: string | null; exam_problem_id: string | null } | null;
};

const sv = (d: string | null) => (d && d in DIFFICULTY_SV ? DIFFICULTY_SV[d as keyof typeof DIFFICULTY_SV] : null);

function exerciseResult(r: ExerciseRow): string {
	if (r.answer === null) return "vet inte";
	if (r.correct === null) return "not judged";
	if (r.correct) return "right";
	const parts = r.parts ?? [];
	const right = parts.filter((p) => p.answer !== null && p.correct === true).length;
	return parts.length > 1 && right > 0 ? `partially right (${right}/${parts.length})` : "wrong";
}

/** The last RECENT attempts on an item (MCQ + exercise, any run), newest first. */
async function recentAttempts(itemId: string): Promise<string[]> {
	const [quiz, exercise] = await Promise.all([
		q<QuizRow[]>(
			supabase
				.from("quiz_attempts")
				.select("answered_at, level, question, answer_index, correct, flagged, difficulty")
				.eq("item_id", itemId)
				.order("answered_at", { ascending: false })
				.limit(RECENT),
			"quiz_attempts",
		),
		q<ExerciseRow[]>(
			supabase
				.from("exercise_attempts")
				.select("answered_at, answer, correct, parts, exercises!inner(item_id, problem, difficulty, exam_problem_id)")
				.eq("exercises.item_id", itemId)
				.order("answered_at", { ascending: false })
				.limit(RECENT) as any,
			"exercise_attempts",
		),
	]);
	const rows = [
		...quiz.map((r) => {
			const result = r.flagged ? "flagged" : r.answer_index === null ? "vet inte" : r.correct ? "right" : "wrong";
			const d = sv(r.difficulty);
			return { at: r.answered_at, text: `MCQ · level ${levelLabel(r.level)}${d ? ` · ${d}` : ""} · ${result} — Q: ${clip(r.question, 150)}` };
		}),
		...exercise.map((r) => {
			const d = sv(r.exercises?.difficulty ?? null);
			const exam = r.exercises?.exam_problem_id ? " · real exam part" : "";
			return { at: r.answered_at, text: `exercise${d ? ` · ${d}` : ""}${exam} · ${exerciseResult(r)} — ${clip(r.exercises?.problem, 150)}` };
		}),
	]
		.sort((a, b) => b.at.localeCompare(a.at))
		.slice(0, RECENT);
	return rows.map((r) => `  - ${localDate(r.at)} · ${r.text}`);
}

export const startDrill = defineTool({
	name: "start_drill",
	label: "Start drill",
	description:
		"Start a drill of the items the user picked (items linked to the subject, content or prerequisite role). Creates a new drill run and returns its id and difficulty, and per item: name, kind, topic, summary, levels 1–3, open difficulties (with ids), the number of tagged exam parts, the last 10 attempts on the item (any run), and its direct prerequisites with levels. With teaching_run_id (a drill started after teaching): the run is linked to it and each item also shows the teaching run's item summary.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code, e.g. TMA976" }),
		items: Type.Array(Type.String(), { minItems: 1, description: "Item ids (from the start line) or names" }),
		difficulty: stringEnum(DIFFICULTY_SV_VALUES, { description: "Start level: Lätt / Medium / Svår / Tenta" }),
		teaching_run_id: Type.Optional(
			Type.String({ description: "The teaching run id from the start line's \"efter undervisning [<run id>]\"; leave out otherwise" }),
		),
	}),
	async execute(_id, p) {
		const difficulty = difficultyFromSv(p.difficulty);
		const teaching = p.teaching_run_id?.trim() ? await getTeachingRun(p.teaching_run_id) : undefined;
		const g = await graphStructure(p.subject);
		if (teaching && teaching.subject_id !== g.subject.id) throw new ToolError(`Teaching run ${teaching.id} belongs to another subject.`);
		const teachingTopic = teaching ? (await resolveTopic(teaching.topic_id)).name : undefined;
		// Any item linked to the subject (content or prerequisite role): prerequisite items of course-layer topics
		// aren't graph node items, but the Teacher teaches them (scope = topic items + transitive prerequisites).
		const allowed = new Set(g.roleOf.keys());
		const items: Item[] = [];
		for (const ref of p.items) {
			const it = await resolveItem(ref);
			if (!allowed.has(it.id)) throw new ToolError(`${it.name} is not linked to ${g.subject.code}.`);
			if (items.some((x) => x.id === it.id)) throw new ToolError(`${it.name} is listed twice.`);
			items.push(it);
		}
		if (items.length === 0) throw new ToolError("Give at least one item.");

		const prereqOf = new Map(items.map((i) => [i.id, g.itemEdges.filter((e) => e.item_id === i.id).map((e) => e.prerequisite_id)]));
		const prereqIds = [...new Set([...prereqOf.values()].flat())];
		const ids = items.map((i) => i.id);
		const [run, mastery, diffs, parts, recent, notes] = await Promise.all([
			createDrillRun(g.subject.id, ids, difficulty, teaching?.id),
			masteryOf([...new Set([...ids, ...prereqIds])]),
			difficultiesOf(ids, true),
			unreservedExamParts(ids),
			Promise.all(ids.map(recentAttempts)),
			teaching ? notesOfRun(teaching.id) : Promise.resolve([]),
		]);
		/** The teaching run's latest item summary per item (what was just taught). */
		const taught = (itemId: string) => notes.filter((x) => x.kind === "item_summary" && x.item_id === itemId).at(-1);
		const itemName = (id: string) => g.allItems.find((i) => i.id === id)?.name ?? id;
		const topicName = (id: string) => g.allTopics.find((t) => t.id === id)?.name ?? "?";
		const row = (itemId: string, l: Level) => mastery.find((m) => m.item_id === itemId && m.level === l);
		const shortLevels = (itemId: string) =>
			LEVELS.map((l) => {
				const r = row(itemId, l);
				return `${l}: ${r ? (r.reached ? (r.basis === "tested" ? "yes" : "inferred") : "no") : "untested"}`;
			}).join(", ");

		const out = [
			`Drill run [${run.id}] · ${g.subject.code} · start level ${DIFFICULTY_SV[difficulty]} · ${items.length} item${items.length > 1 ? "s" : ""}${teaching ? ` · after teaching run [${teaching.id}] (topic ${teachingTopic})` : ""}`,
			"",
			"## Items",
		];
		items.forEach((it, idx) => {
			const d = diffs.filter((x) => x.item_id === it.id);
			const pre = prereqOf.get(it.id) ?? [];
			const t = teaching ? taught(it.id) : undefined;
			out.push(
				`### [${it.id}] ${it.name} · ${it.kind} (${KIND_SV[it.kind] ?? it.kind}) · topic ${topicName(it.topic_id)}`,
				`Summary: ${clip(it.summary, 800) || "–"}`,
				...(teaching ? [`Just taught (teaching summary${t ? `, ${localDate(t.created_at)}` : ""}): ${t ? t.text : "–"}`] : []),
				...LEVELS.map((l) => `Level ${levelLabel(l)}: ${fmtLevel(row(it.id, l))}`),
				`Open difficulties: ${d.length ? d.map((x) => `[${x.id}] ${x.text} (${localDate(x.created_at)})`).join("; ") : "–"}`,
				`Tagged exam parts: ${parts.filter((x) => x.item_id === it.id).length}`,
				`Recent attempts (last ${RECENT}, any run, newest first):`,
				...(recent[idx]!.length ? recent[idx]! : ["  –"]),
				`Direct prerequisites: ${pre.length ? pre.map((id) => `${itemName(id)} (levels ${shortLevels(id)})`).join("; ") : "–"}`,
				"",
			);
		});
		out.push(`Next: ask the first card right away (difficulty ${DIFFICULTY_SV[difficulty]}), without any introduction.`);
		// details: the web app shows the drill bar (Nästa uppgift) once this call ended OK.
		// teaching_run_id / topic: the drill bar also shows "Tillbaka till Teachern" (a fresh Teacher session on that topic).
		return ok(out.join("\n"), {
			run_id: run.id,
			subject: g.subject.code,
			difficulty,
			items: items.map((i) => i.name),
			...(teaching ? { teaching_run_id: teaching.id, topic: teachingTopic } : {}),
		});
	},
});

export const DRILL_TOOLS = [startDrill];
