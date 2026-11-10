/**
 * Teacher tools (plan D1): teaching runs (plan, notes, item summaries, finish), exercise cards checked
 * by the SymPy helper (undecided → judged by the Teacher), topic progress. ask_mcq / set_mastery /
 * difficulty tools are shared with the Quizzer (mastery/tools.ts) and accept a teaching run id.
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getSubjectById, isUuid, loadGraph, q, resolveItem } from "../graph/store.ts";
import { COMMENT_REMINDER, formatScope, normalizeThoughts, topicScope } from "../mastery/tools.ts";
import { localDate } from "../mastery/store.ts";
import { emitPauseChanged } from "../pause.ts";
import type { ExerciseResult } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import { ANSWER_TYPES, type AnswerSpec, type AnswerType, checkAnswer, validateSpec } from "../sympy/checker.ts";
import type { ToolContext, ToolUi } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import {
	activeOrNewTeachingRun,
	addTeachingNote,
	type Exercise,
	getActiveTeachingRun,
	getExerciseAttempt,
	latestFinishedCalibration,
	normalizePlan,
	notesOfRun,
	type PlanEntry,
	previousFinishedTeachingRun,
	setTopicDone,
	type TeachingRun,
	updateTeachingRun,
} from "./store.ts";

const clip = (s: string | null | undefined, max: number) => {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

async function names() {
	const { items, topics } = await loadGraph();
	return {
		item: (id: string | null) => (id ? (items.find((i) => i.id === id)?.name ?? id) : "–"),
		topic: (id: string) => topics.find((t) => t.id === id)?.name ?? id,
	};
}

function fmtPlan(plan: PlanEntry[], itemName: (id: string) => string): string[] {
	if (plan.length === 0) return ["(no plan yet)"];
	return plan.map((e, i) => `${i + 1}. [${e.item_id}] ${itemName(e.item_id)} · ${e.status}`);
}

async function runLabel(run: TeachingRun): Promise<{ subject: string; topic: string }> {
	const [s, n] = await Promise.all([getSubjectById(run.subject_id), names()]);
	return { subject: s.code, topic: n.topic(run.topic_id) };
}

// ---------- start_teaching ----------

export const startTeaching = defineTool({
	name: "start_teaching",
	label: "Start teaching",
	description:
		"Start (or resume) teaching one topic of a subject. Returns the run id; the latest finished calibration (summary + date); the previous finished teaching run's summary; the scope (the topic's items + transitive prerequisites, with levels, open difficulties and exam-part counts); the lesson plan with statuses; all item summaries; and the running notes since the last item summary.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code, e.g. TMA976" }),
		topic: Type.String({ description: "Topic id or name" }),
	}),
	async execute(_id, p) {
		const sc = await topicScope(p.subject, p.topic);
		const { run, resumed } = await activeOrNewTeachingRun(sc.subject.id, sc.topic.id);
		const [cal, prev, notes, n] = await Promise.all([
			latestFinishedCalibration(sc.subject.id, sc.topic.id),
			previousFinishedTeachingRun(sc.subject.id, sc.topic.id, run.id),
			notesOfRun(run.id),
			names(),
		]);
		const lastSummaryIdx = notes.map((x) => x.kind).lastIndexOf("item_summary");
		const summaries = notes.filter((x) => x.kind === "item_summary");
		const recent = notes.slice(lastSummaryIdx + 1).filter((x) => x.kind === "note");
		const out = [
			`Run [${run.id}] · ${resumed ? `RESUMED (started ${localDate(run.started_at)})` : "new"} · ${sc.subject.code} · topic ${sc.topic.name}${sc.layer === "start" ? " (start layer: outside prerequisites of the course)" : ""}`,
			"",
			"## Latest calibration",
			cal ? `Finished ${localDate(cal.finished_at ?? cal.started_at)}:\n${cal.summary ?? "(no summary)"}` : "None: no finished calibration of this topic. Probe the starting point with a few checks first.",
			"",
			"## Previous teaching run",
			prev ? `Finished ${localDate(prev.finished_at ?? prev.updated_at)} (${prev.outcome ?? "?"}):\n${prev.summary ?? "(no summary)"}` : "None.",
			"",
			...(await formatScope(sc)),
			"",
			"## Lesson plan",
			...fmtPlan(run.plan, n.item),
			"",
			`## Item summaries (${summaries.length})`,
			...(summaries.length ? summaries.map((x) => `### ${n.item(x.item_id)} (${localDate(x.created_at)})\n${x.text}`) : ["–"]),
			"",
			`## Notes since the last item summary (${recent.length})`,
			...(recent.length ? recent.map((x) => `- ${localDate(x.created_at)}${x.item_id ? ` [${n.item(x.item_id)}]` : ""}: ${x.text}`) : ["–"]),
			"",
		];
		if (run.plan.length === 0) out.push("Next: propose a lesson plan and wait for the user's approval, then call set_lesson_plan.");
		else {
			const active = run.plan.find((e) => e.status === "active");
			out.push(active ? `Next: continue with ${n.item(active.item_id)} (active).` : "Next: all plan items are done: give the final mixed check.");
		}
		return ok(out.join("\n"));
	},
});

// ---------- set_lesson_plan ----------

export const setLessonPlan = defineTool({
	name: "set_lesson_plan",
	label: "Set lesson plan",
	description:
		"Replace the run's lesson plan with the approved items, in teaching order. Items already done stay done (done items left out are kept first), unless listed in reopen; items that were planned but are left out become skipped. The first item not done becomes active.",
	parameters: Type.Object({
		run_id: Type.String(),
		items: Type.Array(Type.String(), { minItems: 1, description: "Item ids or names, in teaching order" }),
		reopen: Type.Optional(
			Type.Array(Type.String(), { description: "Done items to teach again (e.g. weak in the final check): they go back to pending. Must also be in items." }),
		),
	}),
	async execute(_id, p) {
		const run = await getActiveTeachingRun(p.run_id);
		const ids: string[] = [];
		for (const ref of p.items) {
			const it = await resolveItem(ref);
			if (ids.includes(it.id)) throw new ToolError(`${it.name} is listed twice.`);
			ids.push(it.id);
		}
		const reopen = new Set<string>();
		for (const ref of p.reopen ?? []) {
			const it = await resolveItem(ref);
			if (!ids.includes(it.id)) throw new ToolError(`${it.name} is in reopen but not in items.`);
			reopen.add(it.id);
		}
		const old = new Map(run.plan.map((e) => [e.item_id, e.status]));
		const keptDone = run.plan.filter((e) => e.status === "done" && !ids.includes(e.item_id));
		const listed: PlanEntry[] = ids.map((id) => ({ item_id: id, status: old.get(id) === "done" && !reopen.has(id) ? "done" : "pending" }));
		const dropped: PlanEntry[] = run.plan
			.filter((e) => !ids.includes(e.item_id) && e.status !== "done")
			.map((e) => ({ item_id: e.item_id, status: "skipped" }));
		const plan = normalizePlan([...keptDone, ...listed, ...dropped]);
		await updateTeachingRun(run.id, { plan });
		const n = await names();
		return ok(`Lesson plan saved:\n${fmtPlan(plan, n.item).join("\n")}`);
	},
});

// ---------- add_teaching_note ----------

export const addTeachingNoteTool = defineTool({
	name: "add_teaching_note",
	label: "Add teaching note",
	description:
		"Store a short running note (Swedish): what was covered, what worked, open questions. Notes are the record if the chat closes abruptly; the next session sees the notes since the last item summary.",
	parameters: Type.Object({
		run_id: Type.String(),
		text: Type.String({ description: "Short, Swedish" }),
		item: Type.Optional(Type.String({ description: "Item id or name it is about" })),
	}),
	async execute(_id, p) {
		const run = await getActiveTeachingRun(p.run_id);
		const text = p.text.trim();
		if (!text) throw new ToolError("The note must not be empty.");
		const item = p.item ? await resolveItem(p.item) : undefined;
		await addTeachingNote(run.id, "note", text, item?.id ?? null);
		await updateTeachingRun(run.id, {});
		return ok("Note saved.");
	},
});

// ---------- complete_item ----------

function buildCompleteItem(ctx: ToolContext) {
	return defineTool({
		name: "complete_item",
		label: "Complete item",
		description:
			"Mark a plan item as done and store its summary (Swedish: what was covered, how it went, levels, what to watch out for). The next item continues in a FRESH session that only sees the run (plan, item summaries, notes), so the summary must hold everything the next item needs. End your turn right after this call.",
		parameters: Type.Object({
			run_id: Type.String(),
			item: Type.String({ description: "Item id or name" }),
			summary: Type.String({ description: "Swedish Markdown" }),
		}),
		async execute(_id, p) {
			const run = await getActiveTeachingRun(p.run_id);
			const item = await resolveItem(p.item);
			const summary = p.summary.trim();
			if (!summary) throw new ToolError("The summary must not be empty.");
			const inPlan = run.plan.some((e) => e.item_id === item.id);
			const plan = normalizePlan(
				inPlan ? run.plan.map((e) => (e.item_id === item.id ? { ...e, status: "done" as const } : e)) : [...run.plan, { item_id: item.id, status: "done" as const }],
			);
			await addTeachingNote(run.id, "item_summary", summary, item.id);
			await updateTeachingRun(run.id, { plan });
			const n = await names();
			const next = plan.find((e) => e.status === "active");
			const label = next ? n.item(next.item_id) : "Slutkontroll";
			const { subject, topic } = await runLabel(run);
			const done = plan.filter((e) => e.status === "done").length;
			const total = plan.filter((e) => e.status !== "skipped").length;
			if (ctx.requestFreshSession) {
				ctx.requestFreshSession({ subject, topic, label });
				return ok(
					`${item.name} done (${done}/${total}). Next: ${next ? n.item(next.item_id) : "the final mixed check"}. A fresh session takes over when this turn ends: end your turn now with at most one short sentence, and don't start the next item.`,
				);
			}
			return ok(`${item.name} done (${done}/${total}). Next: ${next ? n.item(next.item_id) : "the final mixed check"}.`);
		},
	});
}

// ---------- finish_teaching ----------

export const finishTeaching = defineTool({
	name: "finish_teaching",
	label: "Finish teaching",
	description:
		"Finish the teaching run. done: true only after the final mixed check went well (marks the topic done in the course graph); done: false when the user stops (the run is stored as stopped). The summary (Swedish Markdown: what was covered, levels, open difficulties, what to repeat) is shown to the user; don't repeat it.",
	parameters: Type.Object({
		run_id: Type.String(),
		done: Type.Boolean(),
		summary: Type.String({ description: "Swedish Markdown" }),
	}),
	async execute(_id, p) {
		const run = await getActiveTeachingRun(p.run_id);
		const summary = p.summary.trim();
		if (!summary) throw new ToolError("The summary must not be empty.");
		const outcome = p.done ? ("done" as const) : ("stopped" as const);
		await updateTeachingRun(run.id, { status: "finished", outcome, summary, finished_at: new Date().toISOString() });
		if (p.done) await setTopicDone(run.subject_id, run.topic_id, true, run.id);
		const { subject, topic } = await runLabel(run);
		// details: the chat shows a summary box ("Lektion klar" / "Lektion pausad").
		return ok(`**${topic} · ${subject}**\n\n${summary}`, { subject, topic, outcome });
	},
});

// ---------- exercises ----------

/** Open exercise cards waiting for judge_exercise: attempt id → card. */
const awaitingJudgement = new Map<string, { cardId: string; ui: ToolUi; base: Omit<ExerciseResult, "status" | "checked_by" | "note"> }>();

const specSchema = Type.Object(
	{
		type: stringEnum(ANSWER_TYPES, {
			description:
				"expression: a number/expression; ode: a solution of an ODE; tuple: ordered values; set: unordered values; limit: a limit (value may be oo, -oo or dne = existerar ej); interval: e.g. [-1, 1) or unions with U; text: anything else (judged by you)",
		}),
		value: Type.Optional(Type.String({ description: "expression / limit / interval: the key, calculator style (x^2/2 + sqrt(x), e^x, ln, pi, oo)" })),
		vars: Type.Optional(Type.Array(Type.String(), { description: "expression: variable names the answer may use" })),
		tolerance: Type.Optional(Type.Number({ description: "expression / limit: absolute tolerance for decimal answers" })),
		equation: Type.Optional(Type.String({ description: "ode: the equation with y', y'', … and bare y, e.g. y'' + y = 0" })),
		function: Type.Optional(Type.String({ description: 'ode: unknown function name (default "y")' })),
		var: Type.Optional(Type.String({ description: 'ode: independent variable (default "x")' })),
		order: Type.Optional(Type.Integer({ minimum: 1, description: "ode: order = number of free constants in a general solution" })),
		particular: Type.Optional(Type.Boolean({ description: "ode: true = a particular solution (no free constants) is asked for" })),
		values: Type.Optional(Type.Array(Type.String(), { description: "tuple / set: the key's elements" })),
		ordered: Type.Optional(Type.Boolean({ description: "tuple: default true" })),
		key: Type.Optional(Type.String({ description: "text: the expected answer, for your own judgement" })),
	},
	{ description: "Machine-checkable key (checked by SymPy). Use type text only when no other type fits." },
);

type SpecInput = {
	type: AnswerType;
	value?: string;
	vars?: string[];
	tolerance?: number;
	equation?: string;
	function?: string;
	var?: string;
	order?: number;
	particular?: boolean;
	values?: string[];
	ordered?: boolean;
	key?: string;
};

function buildSpec(s: SpecInput): AnswerSpec {
	const need = (v: unknown, what: string) => {
		if (v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0)) {
			throw new ToolError(`answer_spec of type ${s.type} needs ${what}.`);
		}
	};
	switch (s.type) {
		case "expression":
			need(s.value, "value");
			return { type: "expression", value: s.value!, ...(s.vars?.length ? { vars: s.vars } : {}), ...(s.tolerance !== undefined ? { tolerance: s.tolerance } : {}) };
		case "ode":
			need(s.equation, "equation");
			need(s.order, "order");
			return { type: "ode", equation: s.equation!, function: s.function?.trim() || "y", var: s.var?.trim() || "x", order: s.order!, ...(s.particular ? { particular: true } : {}) };
		case "tuple":
			need(s.values, "values");
			return { type: "tuple", values: s.values!, ...(s.ordered === false ? { ordered: false } : {}) };
		case "set":
			need(s.values, "values");
			return { type: "set", values: s.values! };
		case "limit":
			need(s.value, "value");
			return { type: "limit", value: s.value!, ...(s.tolerance !== undefined ? { tolerance: s.tolerance } : {}) };
		case "interval":
			need(s.value, "value");
			return { type: "interval", value: s.value! };
		case "text":
			need(s.key, "key");
			return { type: "text", key: s.key! };
	}
	throw new ToolError(`Unknown answer type "${(s as { type: string }).type}".`);
}

function buildAskExercise(ctx: ToolContext) {
	return defineTool({
		name: "ask_exercise",
		label: "Ask exercise",
		description:
			'Show an exercise card and wait for the answer. The card has the problem, a calculator-style answer field with a live preview and "Vet inte". The answer is checked by SymPy against answer_spec; the result, the answer and (on "Visa lösning") your solution are shown on the card. The card has a Thoughtbox where the user may speak or type their reasoning; it is returned as thoughts. Returns right/wrong, or needs_judgement with an attempt id when SymPy can\'t decide (always for type text): then judge it with judge_exercise. The exercise and attempt are stored. The card shows the points.',
		parameters: Type.Object({
			run_id: Type.String({ description: "The teaching run" }),
			item: Type.String({ description: "Item id or name the exercise practises" }),
			problem: Type.String({ description: "Swedish, Markdown + LaTeX; say what form the answer should have" }),
			answer_spec: specSchema,
			answer_display: Type.String({ description: "The answer as shown to the user after answering (Swedish, LaTeX)" }),
			solution: Type.String({ description: "Full solution (Swedish, Markdown + LaTeX), shown on \"Visa lösning\"" }),
			points: Type.Optional(
				Type.Number({
					exclusiveMinimum: 0,
					description: "What this exercise would be worth on the course exam; required unless exam_problem_id is a part with stored points (then those are used)",
				}),
			),
			exam_problem_id: Type.Optional(Type.String({ description: "The exam part (from get_item_exam_parts) when this IS a real exam part" })),
		}),
		async execute(toolCallId, p, signal) {
			if (!ctx.ui) throw new ToolError("ask_exercise needs the web chat (no UI in this session).");
			const run = await getActiveTeachingRun(p.run_id);
			const item = await resolveItem(p.item);
			if (!p.problem.trim()) throw new ToolError("The problem must not be empty.");
			if (!p.answer_display.trim() || !p.solution.trim()) throw new ToolError("answer_display and solution must not be empty.");
			const spec = buildSpec(p.answer_spec as SpecInput);
			const v = await validateSpec(spec);
			if ("error" in v) throw new ToolError(`The answer_spec key doesn't parse: ${v.error}. Fix it (calculator style: x^2/2 + sqrt(x), e^x, ln x, pi, oo).`);
			if (p.points !== undefined && (!Number.isFinite(p.points) || p.points <= 0)) throw new ToolError("points must be > 0.");
			let examProblemId: string | null = null;
			let examPoints: number | null = null;
			if (p.exam_problem_id) {
				if (!isUuid(p.exam_problem_id)) throw new ToolError(`Invalid exam_problem_id "${p.exam_problem_id}".`);
				const rows = await q<{ id: string; points: number | null; exams: { reserved: boolean } | null }[]>(
					supabase.from("exam_problems").select("id, points, exams(reserved)").eq("id", p.exam_problem_id.trim()) as any,
					"exam_problems",
				);
				if (!rows[0] || rows[0].exams?.reserved) throw new ToolError(`Unknown exam part ${p.exam_problem_id}.`);
				examProblemId = rows[0].id;
				examPoints = rows[0].points === null ? null : Number(rows[0].points);
			}
			const points = examPoints ?? p.points;
			if (points === undefined) {
				throw new ToolError(
					examProblemId
						? "Give points (this exam part has no stored points): what the exercise would be worth on the course exam."
						: "Give points (no exam_problem_id): what the exercise would be worth on the course exam.",
				);
			}

			const exercise = await q<Exercise>(
				supabase
					.from("exercises")
					.insert({
						item_id: item.id,
						teaching_run_id: run.id,
						exam_problem_id: examProblemId,
						problem: p.problem,
						answer_spec: spec,
						answer_display: p.answer_display,
						solution: p.solution,
						points,
					})
					.select("*")
					.single(),
				"exercises",
			);

			const askedAt = new Date();
			let answer;
			try {
				answer = await ctx.ui.askExercise({ id: toolCallId, problem: p.problem, answer_type: spec.type, points }, signal);
			} catch (err) {
				throw new ToolError(`The card was not answered: ${(err as Error).message} The exercise [${exercise.id}] was stored without an attempt.`);
			}
			const answeredAt = new Date();
			const text = answer.answer === null ? null : String(answer.answer).trim();
			if (text === "") throw new ToolError("Empty answer from the UI.");
			const thoughts = normalizeThoughts(answer.thoughts);

			const check = text === null ? undefined : await checkAnswer(spec, text);
			const decided = check && check.result !== "undecided";
			const correct = decided ? check!.result === "correct" : null;
			const base = { answer_display: p.answer_display, solution: p.solution, item: item.name };
			let attemptId = "?";
			try {
				const row = await q<{ id: string }>(
					supabase
						.from("exercise_attempts")
						.insert({
							exercise_id: exercise.id,
							teaching_run_id: run.id,
							answer: text,
							confidence: null,
							correct,
							checked_by: decided ? "sympy" : null,
							check_note: check?.note ?? null,
							thoughts,
							asked_at: askedAt.toISOString(),
							answered_at: answeredAt.toISOString(),
							answer_ms: answeredAt.getTime() - askedAt.getTime(),
						})
						.select("id")
						.single(),
					"exercise_attempts",
				);
				attemptId = row.id;
				emitPauseChanged();
			} finally {
				const status: ExerciseResult["status"] = text === null ? "dontknow" : decided ? (correct ? "correct" : "incorrect") : "pending";
				ctx.ui.showExerciseResult(toolCallId, { ...base, status, checked_by: decided ? "sympy" : null, note: decided ? (check?.note ?? null) : null });
			}

			const head = `Attempt [${attemptId}] · exercise [${exercise.id}] · ${item.name}: `;
			const th = thoughts ? ` · thoughts: "${clip(thoughts, 4000)}"` : " · no thoughts";
			if (text === null) return ok(`${head}VET INTE (the user doesn't know)${th}.${COMMENT_REMINDER}`);
			const given = `answered "${clip(text, 200)}"`;
			if (decided) return ok(`${head}${given} · ${correct ? "RIGHT" : "WRONG"} (SymPy: ${check!.note})${th}.${COMMENT_REMINDER}`);
			awaitingJudgement.set(attemptId, { cardId: toolCallId, ui: ctx.ui, base });
			return ok(
				`${head}${given} · NEEDS_JUDGEMENT (${check!.note})${th}. Judge it strictly against the key (${spec.type === "text" ? spec.key : p.answer_display}) and call judge_exercise("${attemptId}", correct, note) now; the card shows "Rättas…" until then.`,
			);
		},
	});
}

export const judgeExercise = defineTool({
	name: "judge_exercise",
	label: "Judge exercise",
	description: "Judge an exercise attempt that SymPy couldn't decide (needs_judgement). Strict: equivalent to the key and in the asked form. The note (Swedish, short) is shown on the card.",
	parameters: Type.Object({
		attempt_id: Type.String(),
		correct: Type.Boolean(),
		note: Type.String({ description: "Swedish, short: why it is right/wrong" }),
	}),
	async execute(_id, p) {
		const a = await getExerciseAttempt(p.attempt_id);
		if (a.answer === null) throw new ToolError("This attempt is a \"Vet inte\"; there is nothing to judge.");
		if (a.checked_by !== null) throw new ToolError(`This attempt was already checked (${a.checked_by}: ${a.correct ? "right" : "wrong"}).`);
		const note = p.note.trim() || null;
		await q(supabase.from("exercise_attempts").update({ correct: p.correct, checked_by: "ai", check_note: note }).eq("id", a.id), "exercise_attempts");
		const card = awaitingJudgement.get(a.id);
		if (card) {
			awaitingJudgement.delete(a.id);
			card.ui.showExerciseResult(card.cardId, { ...card.base, status: p.correct ? "correct" : "incorrect", checked_by: "ai", note });
		}
		return ok(`Attempt [${a.id}] judged ${p.correct ? "RIGHT" : "WRONG"}.${COMMENT_REMINDER}`);
	},
});

export const TEACHING_TOOLS = [startTeaching, setLessonPlan, addTeachingNoteTool, finishTeaching, judgeExercise];
export const TEACHING_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [
	["complete_item", buildCompleteItem],
	["ask_exercise", buildAskExercise],
];
