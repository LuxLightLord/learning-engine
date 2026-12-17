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
import { gradedProblemsOfRun, latestFinishedTentaCheck } from "../grading/store.ts";
import type { DrillDifficulty, ExerciseAnswer, ExerciseResult, ExerciseResultPart } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import { ANSWER_TYPES, type AnswerSpec, type AnswerType, checkAnswer, previewVars, validateSpec } from "../sympy/checker.ts";
import { latexToSympy } from "../sympy/latex.ts";
import type { FinishOpts, ToolContext, ToolUi } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import {
	activeOrNewTeachingRun,
	addTeachingNote,
	type AnswerPartKey,
	type AttemptPart,
	cardDifficulty,
	DIFFICULTY_SV,
	DIFFICULTY_SV_VALUES,
	drillsOfTeachingRun,
	type Exercise,
	getActiveTeachingRun,
	getAnyActiveRun,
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

const fmtNum = (x: number) => `${Math.round(x * 100) / 100}`;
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

/** "- 2026-11-13 · Karakteristisk ekvation: Lätt 4 cards (3 right, 1 wrong); Medium 2 cards (2 right)" */
function fmtDrill(d: Awaited<ReturnType<typeof drillsOfTeachingRun>>[number], itemName: (id: string) => string): string {
	const levels = d.levels.map((l) => {
		const counts = [
			`${l.right} right`,
			...(l.partial ? [`${l.partial} partially right`] : []),
			`${l.wrong} wrong`,
			...(l.dontknow ? [`${l.dontknow} vet inte`] : []),
		];
		const unjudged = l.cards - l.right - l.partial - l.wrong - l.dontknow;
		if (unjudged) counts.push(`${unjudged} not judged`);
		return `${l.difficulty ? DIFFICULTY_SV[l.difficulty] : "?"} ${l.cards} card${l.cards === 1 ? "" : "s"} (${counts.join(", ")})`;
	});
	return `- ${localDate(d.run.started_at)} · ${d.run.item_ids.map(itemName).join(", ")}: ${levels.length ? levels.join("; ") : "no cards answered"}`;
}

// ---------- start_teaching ----------

export const startTeaching = defineTool({
	name: "start_teaching",
	label: "Start teaching",
	description:
		"Start (or resume) teaching one topic of a subject. Returns, in this order: the run id; the latest finished calibration (summary + date); the previous finished teaching run's summary; the lesson plan with statuses; all item summaries; the running notes since the last item summary; the drills linked to the run (items, cards per level, right/wrong); the latest tenta check graded by the Grader (points and feedback per problem), when no item was completed after it; the next step; and the scope (the topic's items with levels, open difficulties and exam-part counts, plus their transitive prerequisites in short form: levels and open difficulties; use get_item for details).",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code, e.g. TMA976" }),
		topic: Type.String({ description: "Topic id or name" }),
	}),
	async execute(_id, p) {
		const sc = await topicScope(p.subject, p.topic);
		const { run, resumed } = await activeOrNewTeachingRun(sc.subject.id, sc.topic.id);
		const [cal, prev, notes, n, drills, check] = await Promise.all([
			latestFinishedCalibration(sc.subject.id, sc.topic.id),
			previousFinishedTeachingRun(sc.subject.id, sc.topic.id, run.id),
			notesOfRun(run.id),
			names(),
			drillsOfTeachingRun(run.id),
			latestFinishedTentaCheck(run.id),
		]);
		const lastSummaryIdx = notes.map((x) => x.kind).lastIndexOf("item_summary");
		const summaries = notes.filter((x) => x.kind === "item_summary");
		const recent = notes.slice(lastSummaryIdx + 1).filter((x) => x.kind === "note");
		// The graded check counts until an item is completed after it (a reopened item taught again; Plans/grader.md §2.1).
		const lastSummaryAt = summaries.at(-1)?.created_at;
		const current = check && (!lastSummaryAt || new Date(check.finished_at ?? check.started_at) > new Date(lastSummaryAt)) ? check : undefined;
		const graded = current ? await gradedProblemsOfRun(current.id) : [];
		const out = [
			`Run [${run.id}] · ${resumed ? `RESUMED (started ${localDate(run.started_at)})` : "new"} · ${sc.subject.code} · topic ${sc.topic.name}${sc.layer === "start" ? " (start layer: outside prerequisites of the course)" : ""}`,
			"",
			"## Latest calibration",
			cal ? `Finished ${localDate(cal.finished_at ?? cal.started_at)}:\n${cal.summary ?? "(no summary)"}` : "None: no finished calibration of this topic. Probe the starting point with a few checks first.",
			"",
			"## Previous teaching run",
			prev ? `Finished ${localDate(prev.finished_at ?? prev.updated_at)} (${prev.outcome ?? "?"}):\n${prev.summary ?? "(no summary)"}` : "None.",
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
			`## Drills in this run (${drills.length})`,
			...(drills.length ? drills.map((d) => fmtDrill(d, n.item)) : ["–"]),
			"",
			"## Tenta check (graded)",
			...(current
				? [
						`Graded by the Grader ${localDate(current.finished_at ?? current.started_at)}: ${fmtNum(current.score ?? 0)}/${fmtNum(current.max_points ?? 0)} p.`,
						...graded.flatMap((g) => [
							`- ${g.generated ? "Generated problem" : `Exam problem ${g.problem_number ?? "?"}`}: ${fmtNum(g.points)}/${fmtNum(g.max_points)} p${g.transcription === null ? " (nothing handed in)" : ""} · items: ${g.item_ids.map(n.item).join(", ") || "–"}${g.points < g.max_points ? " · LOST POINTS" : ""}`,
							`  Feedback: ${g.feedback ?? "–"}`,
							...g.parts.filter((x) => x.points < x.max_points).map((x) => `  ${x.part ? `${x.part}) ` : ""}${fmtNum(x.points)}/${fmtNum(x.max_points)} p: ${x.comment}`),
						]),
						`Grader's summary:\n${current.summary ?? "–"}`,
					]
				: ["–"]),
			"",
		];
		const { subject, topic } = await runLabel(run);
		let tentaReady = false;
		if (run.plan.length === 0) out.push("Next: propose a lesson plan and wait for the user's approval, then call set_lesson_plan.");
		else {
			const active = run.plan.find((e) => e.status === "active");
			if (active) out.push(`Next: continue with ${n.item(active.item_id)} (active).`);
			else if (current) {
				out.push(
					"Next: decide on your own judgement from the graded tenta check: finish_teaching(done: true), or reopen the items with errors (set_lesson_plan(..., reopen)) and continue with them.",
				);
			} else {
				tentaReady = true;
				out.push("Next: the tenta check. The user starts it with Till tentan (the Grader picks and grades it); end your turn with at most one short sentence.");
			}
		}
		out.push("", ...(await formatScope(sc, { compactPrerequisites: true })));
		// details: tenta_ready → the web shows a Till tentan box (a resumed run needs a button too).
		return ok(out.join("\n"), tentaReady ? { tenta_ready: true, run_id: run.id, subject, topic } : undefined);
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

export const completeItem = defineTool({
	name: "complete_item",
	label: "Complete item",
	description:
		"Mark a plan item as done, store its summary (Swedish: what was covered, how it went, levels, what to watch out for) and recommend drilling it or not. The chat then shows an item-done box where the user chooses Drilla (the Driller drills the item in this chat) or Nästa item; the next item runs in a FRESH session that only sees the run (plan, item summaries, notes, drills), so the summary must hold everything the next item needs. End your turn right after this call.",
	parameters: Type.Object({
		run_id: Type.String(),
		item: Type.String({ description: "Item id or name" }),
		summary: Type.String({ description: "Swedish Markdown" }),
		drill: Type.Boolean({ description: "Recommend drilling this item (usually yes for calculation techniques with many steps, usually no for definitions/theorems)" }),
		drill_reason: Type.String({ description: "One Swedish sentence: why drilling is or isn't recommended (shown in the item-done box)" }),
	}),
	async execute(_id, p) {
		const run = await getActiveTeachingRun(p.run_id);
		const item = await resolveItem(p.item);
		const summary = p.summary.trim();
		if (!summary) throw new ToolError("The summary must not be empty.");
		const drillReason = p.drill_reason.trim();
		if (!drillReason) throw new ToolError("drill_reason must not be empty.");
		const inPlan = run.plan.some((e) => e.item_id === item.id);
		const plan = normalizePlan(
			inPlan ? run.plan.map((e) => (e.item_id === item.id ? { ...e, status: "done" as const } : e)) : [...run.plan, { item_id: item.id, status: "done" as const }],
		);
		await addTeachingNote(run.id, "item_summary", summary, item.id);
		await updateTeachingRun(run.id, { plan });
		const n = await names();
		const next = plan.find((e) => e.status === "active");
		const nextLabel = next ? n.item(next.item_id) : null;
		const { subject, topic } = await runLabel(run);
		const done = plan.filter((e) => e.status === "done").length;
		const total = plan.filter((e) => e.status !== "skipped").length;
		// details: the chat shows the item-done box (Drilla <item> / Nästa item / Till tentan).
		return ok(
			`${item.name} done (${done}/${total}). Next: ${nextLabel ?? "the tenta check (the user starts it with Till tentan; the Grader grades it)"}. End your turn now with at most one short sentence; the user chooses Drilla or ${nextLabel ? "Nästa item" : "Till tentan"}.`,
			{ run_id: run.id, subject, topic, item_id: item.id, item: item.name, drill: p.drill, drill_reason: drillReason, next_label: nextLabel },
		);
	},
});

// ---------- finish_teaching ----------

export const finishTeaching = defineTool({
	name: "finish_teaching",
	label: "Finish teaching",
	description:
		"Finish the teaching run. done: true when the tenta check graded by the Grader shows the topic is mastered (your judgement) (marks the topic done in the course graph); done: false when the user stops (the run is stored as stopped). The summary (Swedish Markdown: what was covered, levels, open difficulties, what to repeat) is shown to the user; don't repeat it.",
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

/** What a card result is built from besides the attempt's parts: per-part labels and keys, solution, item name. */
export type ResultBase = { keys: { label: string | null; display: string }[]; solution: string; item: string };

/** Open exercise cards waiting for judge_exercise: attempt id → card. */
const awaitingJudgement = new Map<string, { cardId: string; ui: ToolUi; base: ResultBase }>();

type PartStatus = ExerciseResultPart["status"];
const partStatus = (p: AttemptPart): PartStatus =>
	p.answer === null ? "dontknow" : p.checked_by === null ? "pending" : p.correct ? "correct" : "incorrect";

/** The attempt's summary columns and the card's overall status, from its parts (plan §3). */
export function summarize(parts: AttemptPart[]) {
	const multi = parts.length > 1;
	const undecided = parts.some((p) => p.answer !== null && p.checked_by === null);
	const right = parts.filter((p) => p.answer !== null && p.correct === true).length;
	const answer = multi ? parts.map((p, i) => `${i + 1}) ${p.answer ?? "–"}`).join("; ") : parts[0]!.answer;
	const correct = undecided ? null : right === parts.length;
	const checked_by: AttemptPart["checked_by"] = undecided ? null : parts.some((p) => p.checked_by === "ai") ? "ai" : "sympy";
	const check_note = multi
		? parts
				.map((p, i) => (p.note ? `${i + 1}) ${p.note}` : null))
				.filter((x) => x !== null)
				.join("; ") || null
		: parts[0]!.note;
	const status: ExerciseResult["status"] = undecided ? "pending" : right === parts.length ? "correct" : right > 0 ? "partial" : "incorrect";
	return { answer, correct, checked_by, check_note, status, right };
}

/** Card result from the parts; parts null = whole-card "Vet inte". */
export function cardResult(base: ResultBase, parts: AttemptPart[] | null): ExerciseResult {
	const rows: ExerciseResultPart[] = base.keys.map((k, i) => {
		const p = parts?.[i] ?? { answer: null, correct: null, checked_by: null, note: null };
		const status = partStatus(p);
		return { label: k.label, answer_display: k.display, answer: p.answer, status, checked_by: p.checked_by, note: status === "pending" ? null : p.note };
	});
	return { status: parts ? summarize(parts).status : "dontknow", parts: rows, solution: base.solution, item: base.item };
}

export const overallText = (parts: AttemptPart[]): string => {
	const s = summarize(parts);
	const frac = `${s.right}/${parts.length}`;
	if (s.status === "correct") return "RIGHT";
	if (s.status === "partial") return `PARTIALLY RIGHT (${frac})`;
	if (s.status === "incorrect") return parts.length > 1 ? `WRONG (${frac})` : "WRONG";
	return `NEEDS_JUDGEMENT (${frac} right so far)`;
};

export const specSchema = Type.Object(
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
		conditions: Type.Optional(Type.Array(Type.String(), { description: "ode: initial conditions like y(0)=1, y'(0)=0; use with particular: true" })),
		values: Type.Optional(Type.Array(Type.String(), { description: "tuple / set: the key's elements" })),
		ordered: Type.Optional(Type.Boolean({ description: "tuple: default true" })),
		key: Type.Optional(Type.String({ description: "text: the expected answer, for your own judgement" })),
	},
	{ description: "Machine-checkable key (checked by SymPy). Use type text only when no other type fits." },
);

export type SpecInput = {
	type: AnswerType;
	value?: string;
	vars?: string[];
	tolerance?: number;
	equation?: string;
	function?: string;
	var?: string;
	order?: number;
	particular?: boolean;
	conditions?: string[];
	values?: string[];
	ordered?: boolean;
	key?: string;
};

export function buildSpec(s: SpecInput): AnswerSpec {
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
			return { type: "ode", equation: s.equation!, function: s.function?.trim() || "y", var: s.var?.trim() || "x", order: s.order!, ...(s.particular ? { particular: true } : {}),
				...(s.conditions?.length ? { conditions: s.conditions } : {}),
			};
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
			'Show an exercise card and wait for the answer. The card has the problem, 1–6 answer parts (answers), each with its own type and key and a math field (MathLive) with a live preview, and "Vet inte". Each part is checked separately by SymPy against its answer_spec; a label is required for every part when there are 2+ parts; a part left empty counts as "vet inte" for that part. The result (Rätt / Delvis rätt / Fel), the answers, each part\'s key and (on "Visa lösning") your solution are shown on the card. The card has a Thoughtbox where the user may type their reasoning; it is returned as reasoning. The user\'s answers are returned as LaTeX (text parts as Markdown with $…$ math). Returns right/wrong per part, and needs_judgement with an attempt id for the parts SymPy can\'t decide (always for type text): then judge them with judge_exercise. The exercise and attempt are stored. The card shows the points.',
		parameters: Type.Object({
			run_id: Type.String({ description: "The teaching or drill run" }),
			item: Type.String({ description: "Item id or name the exercise practises" }),
			difficulty: Type.Optional(
				stringEnum(DIFFICULTY_SV_VALUES, { description: "Drill runs only (required there): the card's level Lätt / Medium / Svår / Tenta" }),
			),
			problem: Type.String({ description: "Swedish, Markdown + LaTeX; say what form the answer should have" }),
			answers: Type.Array(
				Type.Object({
					label: Type.Optional(Type.String({ description: "Short Swedish label shown before the field, e.g. y(x) = or Intervall; required when there are 2+ parts" })),
					answer_spec: specSchema,
					answer_display: Type.String({ description: "This part's answer as shown to the user after answering (Swedish, LaTeX)" }),
				}),
				{ minItems: 1, maxItems: 6, description: "1–6 answer parts, each with its own type and key, checked separately" },
			),
			solution: Type.String({ description: "Full solution (Swedish, Markdown + LaTeX), shown on \"Visa lösning\"" }),
			points: Type.Optional(
				Type.Number({
					exclusiveMinimum: 0,
					description: "What this exercise would be worth on the course exam; required unless exam_problem_id is a part with stored points (then those are used)",
				}),
			),
			exam_problem_id: Type.Optional(
				Type.String({ description: "The exam part (from get_item_exam_parts) when this IS a real exam part; not allowed in drill runs" }),
			),
		}),
		async execute(toolCallId, p, signal) {
			if (!ctx.ui) throw new ToolError("ask_exercise needs the web chat (no UI in this session).");
			const run = await getAnyActiveRun(p.run_id);
			if (run.kind === "calibration" || run.kind === "grading") throw new ToolError(`ask_exercise is not available in ${run.kind} runs (use a teaching or drill run).`);
			const difficulty = cardDifficulty(run, p.difficulty);
			if (run.kind === "drill" && p.exam_problem_id) throw new ToolError("Drills never use real exam parts: write a new exercise (modelled on the exam parts) and leave out exam_problem_id.");
			const runCols = run.kind === "drill" ? { drill_run_id: run.run.id } : { teaching_run_id: run.run.id };
			const item = await resolveItem(p.item);
			if (!p.problem.trim()) throw new ToolError("The problem must not be empty.");
			if (!p.solution.trim()) throw new ToolError("The solution must not be empty.");
			if (p.answers.length < 1 || p.answers.length > 6) throw new ToolError("answers must have 1–6 parts.");
			const multi = p.answers.length > 1;
			const keys: AnswerPartKey[] = [];
			for (const [i, a] of p.answers.entries()) {
				const label = a.label?.trim() || null;
				if (multi && !label) throw new ToolError(`Part ${i + 1} needs a label (required for every part when there are 2+ parts).`);
				const name = multi ? `Part ${i + 1} (${label}): ` : "";
				if (!a.answer_display.trim()) throw new ToolError(`${name}answer_display must not be empty.`);
				let spec: AnswerSpec;
				try {
					spec = buildSpec(a.answer_spec as SpecInput);
				} catch (err) {
					if (err instanceof ToolError && name) throw new ToolError(`${name}${err.message}`);
					throw err;
				}
				keys.push({ label: multi ? label : null, spec, display: a.answer_display });
			}
			const checks = await Promise.all(keys.map((k) => validateSpec(k.spec)));
			for (const [i, v] of checks.entries()) {
				if ("error" in v) {
					const name = multi ? `Part ${i + 1} (${keys[i]!.label}): the` : "The";
					throw new ToolError(`${name} answer_spec key doesn't parse: ${v.error}. Fix it (calculator style: x^2/2 + sqrt(x), e^x, ln x, pi, oo).`);
				}
			}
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
						...runCols,
						...(difficulty ? { difficulty } : {}),
						exam_problem_id: examProblemId,
						problem: p.problem,
						answer_parts: keys,
						solution: p.solution,
						points,
					})
					.select("*")
					.single(),
				"exercises",
			);

			const askedAt = new Date();
			const cardParts = keys.map((k) => ({ label: k.label, answer_type: k.spec.type, ...previewVars(k.spec) }));
			const state: ExerciseState = { run_id: run.run.id, exercise_id: exercise.id, item_name: item.name, keys, solution: p.solution, multi, difficulty, runCols };
			let answer;
			try {
				answer = await ctx.ui.askExercise({ id: toolCallId, problem: p.problem, parts: cardParts, points, ...(difficulty ? { difficulty } : {}) }, signal, { tool: "ask_exercise", state, askedAt });
			} catch (err) {
				throw new ToolError(exerciseNotAnswered((err as Error).message, exercise.id));
			}
			return finishExercise(toolCallId, state, answer, ctx.ui, { askedAt, answeredAt: new Date(), restored: false });
		},
	});
}

/** ask_exercise's state between showing the card and finishing it (saved for card restore; contains the keys). */
export interface ExerciseState {
	run_id: string;
	exercise_id: string;
	item_name: string;
	keys: AnswerPartKey[];
	solution: string;
	multi: boolean;
	difficulty: DrillDifficulty | null;
	runCols: { drill_run_id: string } | { teaching_run_id: string };
}

/** ask_exercise's error text when the card was not answered (Stop, chat closed). */
export const exerciseNotAnswered = (reason: string, exerciseId: string) =>
	`The card was not answered: ${reason} The exercise [${exerciseId}] was stored without an attempt.`;

/** ask_exercise's second half: check the parts, store the attempt, show the result on the card, return the tool result. */
export async function finishExercise(cardId: string, s: ExerciseState, answer: ExerciseAnswer, ui: ToolUi, opts: FinishOpts) {
	const { keys, multi, difficulty, runCols } = s;
	const { askedAt, answeredAt } = opts;
	let texts: (string | null)[] | null = null;
	if (answer.answers !== null) {
		if (!Array.isArray(answer.answers) || answer.answers.length !== keys.length) {
			throw new ToolError(`The UI sent ${Array.isArray(answer.answers) ? answer.answers.length : "no"} answers for ${keys.length} parts.`);
		}
		texts = answer.answers.map((a) => (a === null ? null : String(a).trim() || null));
		if (texts.every((t) => t === null)) throw new ToolError("Empty answer from the UI.");
	}
	const thoughts = normalizeThoughts(answer.thoughts);

	// Each non-empty part is checked separately (the helper queues the requests).
	const parts: AttemptPart[] | null =
		texts === null
			? null
			: await Promise.all(
					texts.map(async (text, i): Promise<AttemptPart> => {
						if (text === null) return { answer: null, correct: null, checked_by: null, note: null };
						const check = await checkAnswer(keys[i]!.spec, latexToSympy(keys[i]!.spec.type, text));
						const decided = check.result !== "undecided";
						return { answer: text, correct: decided ? check.result === "correct" : null, checked_by: decided ? "sympy" : null, note: check.note };
					}),
				);
	const summary = parts ? summarize(parts) : { answer: null, correct: null, checked_by: null, check_note: null };
	const base: ResultBase = { keys: keys.map((k) => ({ label: k.label, display: k.display })), solution: s.solution, item: s.item_name };
	let attemptId = "?";
	try {
		const row = await q<{ id: string }>(
			supabase
				.from("exercise_attempts")
				.insert({
					exercise_id: s.exercise_id,
					...runCols,
					answer: summary.answer,
					confidence: null,
					correct: summary.correct,
					checked_by: summary.checked_by,
					check_note: summary.check_note,
					parts,
					thoughts,
					asked_at: askedAt.toISOString(),
					answered_at: answeredAt.toISOString(),
					answer_ms: opts.restored ? null : answeredAt.getTime() - askedAt.getTime(),
				})
				.select("id")
				.single(),
			"exercise_attempts",
		);
		attemptId = row.id;
		emitPauseChanged();
	} finally {
		ui.showExerciseResult(cardId, cardResult(base, parts), attemptId === "?" ? undefined : attemptId);
	}

	// Drill runs use give_feedback (Plans/conversation-flow-plan.md 1.3); teaching runs keep judge_exercise + the reminder until phase 2.
	const runKind = "drill_run_id" in runCols ? ("drill" as const) : ("teaching" as const);
	const details = { attempt_id: attemptId, run_kind: runKind };
	const feedbackCall = (judge: boolean) =>
		` Now call give_feedback("${attemptId}")${judge ? " (judge the needs_judgement parts in its judgements)" : ""}.`;
	const reminder = runKind === "drill" ? feedbackCall(false) : COMMENT_REMINDER;
	const head = `Attempt [${attemptId}] · exercise [${s.exercise_id}] · ${s.item_name}${difficulty ? ` · ${DIFFICULTY_SV[difficulty]}` : ""}: `;
	const thoughtsText = thoughts ? `reasoning: "${clip(thoughts, 4000)}"` : "no reasoning";
	if (parts === null) return ok(`${head}VET INTE (the user doesn't know) · ${thoughtsText}.${reminder}`, details);
	const keyText = (i: number) => {
		const spec = keys[i]!.spec;
		return spec.type === "text" ? spec.key : keys[i]!.display;
	};
	const pending = parts.map((x, i) => (x.answer !== null && x.checked_by === null ? i + 1 : 0)).filter((n) => n > 0);
	const judgeCall = `call judge_exercise("${attemptId}", parts: [{part, correct, note}]) now`;

	if (!multi) {
		const x = parts[0]!;
		const given = `answered "${x.answer ?? ""}"`;
		if (x.checked_by !== null) return ok(`${head}${given} · ${x.correct ? "RIGHT" : "WRONG"} (SymPy: ${x.note}) · ${thoughtsText}.${reminder}`, details);
		if (runKind === "drill") {
			return ok(
				`${head}${given} · NEEDS_JUDGEMENT (${x.note}; key: ${keyText(0)}) · ${thoughtsText}.${feedbackCall(true)} The card shows "Rättas…" until then.`,
				details,
			);
		}
		awaitingJudgement.set(attemptId, { cardId, ui, base });
		return ok(
			`${head}${given} · NEEDS_JUDGEMENT (${x.note}) · ${thoughtsText}. Judge part 1 strictly against its key (${keyText(0)}) and ${judgeCall}; the card shows "Rättas…" until then.`,
			details,
		);
	}

	const lines = parts.map((x, i) => {
		const name = `- Part ${i + 1} (${keys[i]!.label}): `;
		if (x.answer === null) return `${name}left empty (vet inte)`;
		const given = `answered "${x.answer ?? ""}"`;
		if (x.checked_by !== null) return `${name}${given} · ${x.correct ? "RIGHT" : "WRONG"} (SymPy: ${x.note})`;
		return `${name}${given} · NEEDS_JUDGEMENT (${x.note}; key: ${keyText(i)})`;
	});
	const out = [`${head}${overallText(parts)}`, ...lines, `· ${thoughtsText}`];
	if (pending.length && runKind === "drill") {
		out.push(`${feedbackCall(true).trim()} The card shows "Rättas…" on ${pending.length > 1 ? "those parts" : "that part"} until then.`);
	} else if (pending.length) {
		awaitingJudgement.set(attemptId, { cardId, ui, base });
		out.push(
			`Judge part${pending.length > 1 ? "s" : ""} ${pending.join(", ")} strictly against ${pending.length > 1 ? "their keys" : "its key"} and ${judgeCall}; the card shows "Rättas…" on ${pending.length > 1 ? "those parts" : "that part"} until then.`,
		);
	} else out.push(reminder.trim());
	return ok(out.join("\n"), details);
}

export const judgeExercise = defineTool({
	name: "judge_exercise",
	label: "Judge exercise",
	description:
		"Judge the parts of an exercise attempt that SymPy couldn't decide (needs_judgement), all of them in one call. Strict: equivalent to the key and in the asked form. Parts SymPy decided stay as they are. Each note (Swedish, short) is shown on the card.",
	parameters: Type.Object({
		attempt_id: Type.String(),
		parts: Type.Array(
			Type.Object({
				part: Type.Integer({ minimum: 1, description: "Part number, 1-based" }),
				correct: Type.Boolean(),
				note: Type.String({ description: "Swedish, short: why it is right/wrong" }),
			}),
			{ minItems: 1, description: "Every undecided part, once" },
		),
	}),
	async execute(_id, p) {
		const a = await getExerciseAttempt(p.attempt_id);
		if (a.answer === null) throw new ToolError("This attempt is a \"Vet inte\"; there is nothing to judge.");
		if (!a.parts) throw new ToolError(`Attempt ${a.id} has no per-part data; it can't be judged.`);
		const parts = a.parts.map((x) => ({ ...x }));
		const seen = new Set<number>();
		for (const j of p.parts) {
			if (!Number.isInteger(j.part) || j.part < 1 || j.part > parts.length) {
				throw new ToolError(`Part ${j.part} doesn't exist (the exercise has ${parts.length} part${parts.length > 1 ? "s" : ""}).`);
			}
			if (seen.has(j.part)) throw new ToolError(`Part ${j.part} is listed twice.`);
			seen.add(j.part);
			const x = parts[j.part - 1]!;
			if (x.answer === null) throw new ToolError(`Part ${j.part} was left empty (vet inte); there is nothing to judge.`);
			if (x.checked_by !== null) throw new ToolError(`Part ${j.part} was already checked (${x.checked_by}: ${x.correct ? "right" : "wrong"}).`);
		}
		const missing = parts.map((x, i) => (x.answer !== null && x.checked_by === null && !seen.has(i + 1) ? i + 1 : 0)).filter((n) => n > 0);
		if (missing.length) throw new ToolError(`Judge all undecided parts in one call; missing: part ${missing.join(", ")}.`);
		for (const j of p.parts) parts[j.part - 1] = { ...parts[j.part - 1]!, correct: j.correct, checked_by: "ai", note: j.note.trim() || null };
		const s = summarize(parts);
		await q(
			supabase.from("exercise_attempts").update({ parts, correct: s.correct, checked_by: s.checked_by, check_note: s.check_note }).eq("id", a.id),
			"exercise_attempts",
		);
		const card = awaitingJudgement.get(a.id);
		if (card) {
			awaitingJudgement.delete(a.id);
			card.ui.showExerciseResult(card.cardId, cardResult(card.base, parts));
		}
		if (parts.length === 1) return ok(`Attempt [${a.id}] judged ${parts[0]!.correct ? "RIGHT" : "WRONG"}.${COMMENT_REMINDER}`);
		const judged = [...p.parts].sort((x, y) => x.part - y.part).map((j) => `part ${j.part} ${j.correct ? "RIGHT" : "WRONG"}`);
		return ok(`Attempt [${a.id}] judged: ${judged.join(", ")} → ${overallText(parts)}.${COMMENT_REMINDER}`);
	},
});

export const TEACHING_TOOLS = [startTeaching, setLessonPlan, addTeachingNoteTool, completeItem, finishTeaching, judgeExercise];
export const TEACHING_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [["ask_exercise", buildAskExercise]];
