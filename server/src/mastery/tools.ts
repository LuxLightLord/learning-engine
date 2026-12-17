/**
 * Quizzer tools (plan C2): calibration runs, MCQ cards, mastery per item × level (with transitive
 * inference to prerequisites) and difficulties. Each write re-renders the affected item notes.
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	allEdges,
	type Edge,
	getSubject,
	getSubjectById,
	isUuid,
	type Item,
	loadGraph,
	q,
	resolveItem,
	resolveTopic,
	type Subject,
	type Topic,
	unreservedExamParts,
} from "../graph/store.ts";
import { emitGraphChanged } from "../events.ts";
import { emitPauseChanged } from "../pause.ts";
import { type AnyRun, cardDifficulty, DIFFICULTY_SV, DIFFICULTY_SV_VALUES, getAnyActiveRun, getAnyRun, attemptRunColumns, runColumns } from "../teaching/store.ts";
import type { DrillDifficulty, McqAnswer } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import type { FinishOpts, ToolContext, ToolUi } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { KIND_SV, renderNotes } from "../vault/knowledge.ts";
import {
	activeOrNewRun,
	type Attempt,
	attemptsOfRun,
	difficultiesOf,
	getActiveRun,
	getDifficulty,
	type Level,
	LEVEL_SV,
	LEVELS,
	levelValue,
	localDate,
	masteryOf,
	type MasteryRow,
	transitivePrerequisites,
} from "./store.ts";

const oneLine = (s: string | null | undefined, max = 160) => {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	const sentence = t.match(/^.+?[.!?](\s|$)/)?.[0]?.trim() ?? t;
	return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
};
const clip = (s: string | null | undefined, max: number) => {
	const t = (s ?? "").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
/** Thoughtbox text: trimmed, empty → null (plan P2). */
/** Appended to Teacher check results: comments must be visible chat text, not only in the thinking. */
export const COMMENT_REMINDER =
	" If the answer or the reasoning shows something beyond the card (a misconception, a lucky guess, a gap or a good insight), write your comment now as visible chat text: the user doesn't see your thinking.";

export const normalizeThoughts = (t: unknown): string | null => (typeof t === "string" && t.trim() ? t.trim() : null);
export const levelLabel = (l: number) => `${l} (${LEVEL_SV[l as Level] ?? "?"})`;
const letter = (i: number) => String.fromCharCode(65 + i);

export function fmtLevel(row: MasteryRow | undefined): string {
	if (!row) return "untested";
	const v = levelValue(row);
	return `${v} (${row.basis} ${localDate(row.assessed_at)}${row.note ? `: ${row.note}` : ""})`;
}

/** Level lines with consecutive identical levels grouped: "Level 1–3 (känner till/förstår/kan tillämpa): yes (tested …: note)". */
export function fmtLevels(row: (l: Level) => MasteryRow | undefined, indent = ""): string[] {
	const out: string[] = [];
	let start = 0;
	for (let i = 1; i <= LEVELS.length; i++) {
		if (i < LEVELS.length && fmtLevel(row(LEVELS[i]!)) === fmtLevel(row(LEVELS[start]!))) continue;
		const ls = LEVELS.slice(start, i);
		const label = ls.length === 1 ? levelLabel(ls[0]!) : `${ls[0]}–${ls.at(-1)} (${ls.map((l) => LEVEL_SV[l]).join("/")})`;
		out.push(`${indent}Level ${label}: ${fmtLevel(row(ls[0]!))}`);
		start = i;
	}
	return out;
}

function fmtAttempt(a: Attempt, itemName: (id: string) => string): string {
	const answer = a.flagged
		? `FLAGGED${a.flag_comment ? ` ("${a.flag_comment}")` : ""}, excluded`
		: a.answer_index === null
			? "vet inte"
			: `${a.correct ? "right" : "wrong"} (chose ${letter(a.answer_index)}, key ${letter(a.correct_index)}), confidence ${a.confidence ?? "?"} %`;
	const thoughts = a.thoughts ? ` · reasoning: "${clip(a.thoughts.replace(/\s+/g, " "), 300)}"` : "";
	return `- [${a.id}] ${itemName(a.item_id)} · level ${levelLabel(a.level)} · ${answer}${thoughts} — Q: ${oneLine(a.question, 120)}`;
}

// ---------- topic scope (start_calibration, start_teaching) ----------

export interface TopicScope {
	subject: Subject;
	topic: Topic;
	/** "course": the topic has content items for the subject; "start": only prerequisite-role items (start layer). */
	layer: "course" | "start";
	/** The topic's own items in scope (content items, or the linked items of a start-layer topic). */
	own: Item[];
	/** The own items + all their transitive prerequisites, sorted top-down. */
	scope: Item[];
	depth: Map<string, number>;
	top: Item[];
	edges: Edge[];
	items: Item[];
	topics: Topic[];
}

/** The topic's items for the subject plus all their transitive prerequisites (any topic). */
export async function topicScope(subjectCode: string, topicRef: string): Promise<TopicScope> {
	const subject = await getSubject(subjectCode);
	const topic = await resolveTopic(topicRef);
	const { items, topics } = await loadGraph();
	const links = await q<{ item_id: string; role: string }[]>(
		supabase.from("subject_items").select("item_id, role").eq("subject_id", subject.id),
		"subject_items",
	);
	const inTopic = items.filter((i) => i.topic_id === topic.id);
	const content = inTopic.filter((i) => links.some((l) => l.item_id === i.id && l.role === "content"));
	const linked = inTopic.filter((i) => links.some((l) => l.item_id === i.id));
	const own = content.length ? content : linked;
	if (own.length === 0) throw new ToolError(`Topic "${topic.name}" has no items linked to ${subject.code}.`);

	const edges = await allEdges();
	const prereqs = transitivePrerequisites(edges, own.map((i) => i.id));
	const scopeIds = new Set([...own.map((i) => i.id), ...prereqs]);
	const byId = new Map(items.map((i) => [i.id, i]));
	const scope = [...scopeIds].map((id) => byId.get(id)).filter((i): i is Item => !!i);

	// Depth from the topic's items (BFS); top items = in-scope items no other in-scope item builds on.
	const depth = new Map<string, number>();
	const queue = own.map((i) => i.id);
	for (const id of queue) depth.set(id, 0);
	while (queue.length) {
		const cur = queue.shift()!;
		for (const e of edges.filter((x) => x.item_id === cur)) {
			if (!depth.has(e.prerequisite_id)) {
				depth.set(e.prerequisite_id, depth.get(cur)! + 1);
				queue.push(e.prerequisite_id);
			}
		}
	}
	const usedInScope = new Set(edges.filter((e) => scopeIds.has(e.item_id) && scopeIds.has(e.prerequisite_id)).map((e) => e.prerequisite_id));
	const top = own.filter((i) => !usedInScope.has(i.id));
	scope.sort((a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || a.name.localeCompare(b.name, "sv"));
	return { subject, topic, layer: content.length ? "course" : "start", own, scope, depth, top, edges, items, topics };
}

/** Scope listing: per item kind, topic, role, depth, summary, prerequisites, levels, open difficulties, exam parts (reserved exams excluded). */
export async function formatScope(sc: TopicScope, opts: { compactPrerequisites?: boolean } = {}): Promise<string[]> {
	const ids = sc.scope.map((i) => i.id);
	const [mastery, diffs, parts] = await Promise.all([masteryOf(ids), difficultiesOf(ids, true), unreservedExamParts(ids)]);
	const ownIds = new Set(sc.own.map((i) => i.id));
	const name = (id: string) => sc.items.find((i) => i.id === id)?.name ?? id;
	const out = [
		`Scope: ${sc.scope.length} items (${sc.own.length} ${sc.layer === "course" ? "content items in the topic" : "items of this start-layer topic"}, ${sc.scope.length - sc.own.length} prerequisites).`,
		`Top items (start here): ${sc.top.map((i) => i.name).join(", ") || "–"}`,
		"",
		opts.compactPrerequisites
			? "## Items (top-down; depth 0 = the topic's own items; prerequisites in short form, details with get_item)"
			: "## Items (top-down; depth 0 = the topic's own items)",
	];
	for (const i of sc.scope) {
		const t = sc.topics.find((x) => x.id === i.topic_id)?.name ?? "?";
		const req = sc.edges.filter((e) => e.item_id === i.id).map((e) => name(e.prerequisite_id));
		const row = (l: Level) => mastery.find((m) => m.item_id === i.id && m.level === l);
		const d = diffs.filter((x) => x.item_id === i.id);
		const openDiffs = d.length ? d.map((x) => `[${x.id}] ${x.text} (${localDate(x.created_at)})`).join("; ") : "–";
		if (opts.compactPrerequisites && !ownIds.has(i.id)) {
			const levels = LEVELS.map((l) => {
				const r = row(l);
				return `${l}: ${r ? (r.reached ? (r.basis === "tested" ? "yes" : "inferred") : "no") : "untested"}`;
			}).join(", ");
			out.push(`- [${i.id}] ${i.name} · topic ${t} · prerequisite · levels ${levels} · open difficulties: ${openDiffs}`);
			continue;
		}
		const role = ownIds.has(i.id) ? (sc.layer === "course" ? "content" : "topic item (start layer)") : "prerequisite";
		out.push(
			`- [${i.id}] ${i.name} · ${i.kind} (${KIND_SV[i.kind]}) · topic ${t} · ${role} · depth ${sc.depth.get(i.id) ?? "?"}`,
			`  Summary: ${oneLine(i.summary) || "–"}`,
			`  Requires: ${req.join(", ") || "–"}`,
			...fmtLevels(row, "  "),
			`  Open difficulties: ${openDiffs}`,
			`  Tagged exam parts: ${parts.filter((x) => x.item_id === i.id).length}`,
		);
	}
	return out;
}

// ---------- start_calibration ----------

export const startCalibration = defineTool({
	name: "start_calibration",
	label: "Start calibration",
	description:
		"Start (or resume) the calibration of one topic for a subject. Returns the run id and the scope: the topic's content items for the subject (for a start-layer topic: its items linked to the subject) plus all their transitive prerequisites (any topic), with each item's levels, open difficulties and number of tagged exam parts. A resumed run also lists its attempts so far.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code, e.g. TMA976" }),
		topic: Type.String({ description: "Topic id or name" }),
	}),
	async execute(_id, p) {
		const sc = await topicScope(p.subject, p.topic);
		const { run, resumed } = await activeOrNewRun(sc.subject.id, sc.topic.id);
		if (!resumed) emitGraphChanged(sc.subject.code);
		const name = (id: string) => sc.items.find((i) => i.id === id)?.name ?? id;
		const out = [
			`Run [${run.id}] · ${resumed ? `RESUMED (started ${localDate(run.started_at)})` : "new"} · ${sc.subject.code} · topic ${sc.topic.name}${sc.layer === "start" ? " (start layer: outside prerequisites of the course)" : ""}`,
			...(await formatScope(sc)),
		];
		if (resumed) {
			const attempts = await attemptsOfRun(run.id);
			out.push("", `## Attempts so far in this run (${attempts.length})`, ...(attempts.length ? attempts.map((a) => fmtAttempt(a, name)) : ["–"]));
		}
		return ok(out.join("\n"));
	},
});

// ---------- get_item_exam_parts ----------

export const getItemExamParts = defineTool({
	name: "get_item_exam_parts",
	label: "Get item exam parts",
	description:
		"Past exam parts tagged with an item (newest exams first): exam part id, exam label, number/part, points, stem, text, answer and a short solution excerpt. Use them to ground questions and exercises.",
	parameters: Type.Object({
		item: Type.String({ description: "Item id or name" }),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Max parts (default 5)" })),
	}),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const parts = (await unreservedExamParts([item.id]))
			.map((r) => r.part)
			.sort((a, b) => (b.exams?.date ?? "").localeCompare(a.exams?.date ?? "") || a.number - b.number || (a.part ?? "").localeCompare(b.part ?? ""));
		if (parts.length === 0) return ok(`No exam parts are tagged with ${item.name}.`);
		const shown = parts.slice(0, p.limit ?? 5);
		const out = [`${parts.length} tagged exam parts for ${item.name}; showing ${shown.length}.`];
		for (const x of shown) {
			out.push(
				"",
				`## [${x.id}] ${x.exams?.label ?? "?"} · uppgift ${x.number}${x.part ?? ""}${x.points !== null ? ` · ${x.points} p` : ""}`,
				...(x.stem_sv ? [`Stem: ${x.stem_sv}`] : []),
				`Text: ${x.text_sv}`,
				`Answer: ${x.answer_sv ?? "–"}`,
				`Solution (excerpt): ${clip(x.solution_sv, 500) || "–"}`,
			);
		}
		return ok(out.join("\n"));
	},
});

// ---------- ask_mcq ----------

function buildAskMcq(ctx: ToolContext) {
	return defineTool({
		name: "ask_mcq",
		label: "Ask MCQ",
		description:
			'Show a multiple-choice card to the user and wait for the answer. The card has the options, "Vet inte" and, in calibration runs, a confidence slider (0–100 %). The item and level are hidden until answered; then the key and your explanation are shown. The card has a Thoughtbox where the user may type their reasoning; it is returned as reasoning. Returns the choice (or "vet inte"), the confidence (calibration runs only) and right/wrong. The attempt is stored. The card shows the points. The options are shuffled before they are shown; the result names the options by text and by their shown letter.',
		parameters: Type.Object({
			run_id: Type.String({ description: "The calibration, teaching or drill run (from start_calibration / start_teaching / start_drill)" }),
			item: Type.String({ description: "Item id or name that the question tests" }),
			difficulty: Type.Optional(
				stringEnum(DIFFICULTY_SV_VALUES, { description: "Drill runs only (required there): the card's level Lätt / Medium / Svår / Tenta" }),
			),
			level: Type.Integer({ minimum: 1, maximum: 3, description: "1 känner till, 2 förstår, 3 kan tillämpa" }),
			question: Type.String({ description: "Swedish, Markdown + LaTeX math; no hints" }),
			options: Type.Array(Type.String(), { minItems: 3, maxItems: 5, description: "3–5 options, exactly one correct" }),
			correct_index: Type.Integer({ minimum: 0, description: "0-based index of the correct option in your list (the options are shuffled before showing)" }),
			explanation: Type.String({ description: 'Short Swedish explanation shown on "Varför?" after answering' }),
			points: Type.Number({
				exclusiveMinimum: 0,
				description: "What this question would be worth on the course exam (compare the exam parts from get_item_exam_parts); shown on the card",
			}),
		}),
		async execute(toolCallId, p, signal) {
			if (!ctx.ui) throw new ToolError("ask_mcq needs the web chat (no UI in this session).");
			const run = await getAnyActiveRun(p.run_id);
			if (run.kind === "grading") throw new ToolError("ask_mcq is not available in grading runs.");
			const difficulty = cardDifficulty(run, p.difficulty);
			const item = await resolveItem(p.item);
			const level = p.level as Level;
			if (!LEVELS.includes(level)) throw new ToolError("level must be 1, 2 or 3.");
			const options = p.options.map((o) => o.trim());
			if (options.length < 3 || options.length > 5) throw new ToolError("Give 3–5 options.");
			if (options.some((o) => !o)) throw new ToolError("Options must not be empty.");
			if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new ToolError("Options must be distinct.");
			if (p.correct_index < 0 || p.correct_index >= options.length) throw new ToolError(`correct_index must be 0–${options.length - 1}.`);
			if (!p.question.trim()) throw new ToolError("The question must not be empty.");
			if (!Number.isFinite(p.points) || p.points <= 0) throw new ToolError("points must be > 0.");

			// Shuffle the options (Fisher–Yates) so the key's position doesn't follow the model's order.
			const perm = options.map((_, i) => i);
			for (let i = perm.length - 1; i > 0; i--) {
				const j = Math.floor(Math.random() * (i + 1));
				[perm[i], perm[j]] = [perm[j], perm[i]];
			}
			const shown = perm.map((i) => options[i]);
			const shownKey = perm.indexOf(p.correct_index);

			const slider = run.kind === "calibration";
			const askedAt = new Date();
			const state: McqState = {
				run_id: run.run.id,
				item_id: item.id,
				item_name: item.name,
				level,
				question: p.question,
				shown,
				shownKey,
				explanation: p.explanation,
				points: p.points,
				difficulty,
				slider,
				run_kind: run.kind,
			};
			let answer;
			try {
				answer = await ctx.ui.askMcq({ id: toolCallId, question: p.question, options: shown, confidence: slider, points: p.points, ...(difficulty ? { difficulty } : {}) }, signal, {
					tool: "ask_mcq",
					state,
					askedAt,
				});
			} catch (err) {
				throw new ToolError(mcqNotAnswered((err as Error).message));
			}
			return finishMcq(toolCallId, state, answer, ctx.ui, { askedAt, answeredAt: new Date(), restored: false });
		},
	});
}

/** ask_mcq's state between showing the card and finishing it (saved for card restore; contains the key). */
export interface McqState {
	run_id: string;
	item_id: string;
	item_name: string;
	level: Level;
	question: string;
	shown: string[];
	shownKey: number;
	explanation: string;
	points: number;
	difficulty: DrillDifficulty | null;
	slider: boolean;
	run_kind: AnyRun["kind"];
}

/** ask_mcq's error text when the card was not answered (Stop, chat closed). */
export const mcqNotAnswered = (reason: string) => `The card was not answered: ${reason} No attempt was stored.`;

/** ask_mcq's second half: validate the answer, store the attempt, show the result on the card, return the tool result. */
export async function finishMcq(cardId: string, s: McqState, answer: McqAnswer, ui: ToolUi, opts: FinishOpts) {
	const run = await getAnyActiveRun(s.run_id);
	const { shown, shownKey, slider, difficulty, level } = s;
	const { askedAt, answeredAt } = opts;
	const idx = answer.answer_index;
	if (idx !== null && (!Number.isInteger(idx) || idx < 0 || idx >= shown.length)) throw new ToolError("Invalid answer from the UI.");
	const conf = slider ? answer.confidence : null;
	if (conf !== null && (!Number.isInteger(conf) || conf < 0 || conf > 100)) throw new ToolError("Invalid confidence from the UI.");
	const correct = idx === null ? null : idx === shownKey;
	const thoughts = normalizeThoughts(answer.thoughts);

	let attemptId = "?";
	try {
		const row = await q<{ id: string }>(
			supabase
				.from("quiz_attempts")
				.insert({
					...attemptRunColumns(run),
					item_id: s.item_id,
					level,
					question: s.question,
					options: shown,
					correct_index: shownKey,
					explanation: s.explanation,
					answer_index: idx,
					confidence: idx === null ? null : conf,
					correct,
					thoughts,
					points: s.points,
					...(difficulty ? { difficulty } : {}),
					asked_at: askedAt.toISOString(),
					answered_at: answeredAt.toISOString(),
					answer_ms: opts.restored ? null : answeredAt.getTime() - askedAt.getTime(),
				})
				.select("id")
				.single(),
			"quiz_attempts",
		);
		attemptId = row.id;
		emitPauseChanged();
	} finally {
		ui.showResult(cardId, { correct_index: shownKey, explanation: s.explanation, item: s.item_name, level }, attemptId === "?" ? undefined : attemptId);
	}

	const head = `Attempt [${attemptId}] · ${s.item_name} · level ${levelLabel(level)}${difficulty ? ` · ${DIFFICULTY_SV[difficulty]}` : ""}: `;
	const th = thoughts ? ` · reasoning: "${clip(thoughts, 4000)}"` : " · no reasoning";
	// Drill runs use give_feedback (Plans/conversation-flow-plan.md 1.3); teaching runs keep the reminder until phase 2.
	const reminder = s.run_kind === "calibration" ? "" : s.run_kind === "drill" ? ` Now call give_feedback("${attemptId}").` : COMMENT_REMINDER;
	const details = { attempt_id: attemptId, run_kind: s.run_kind };
	const key = `key "${clip(shown[shownKey], 120)}", shown as ${letter(shownKey)}`;
	if (idx === null) return ok(`${head}VET INTE (the user doesn't know; ${key})${th}.${reminder}`, details);
	return ok(
		`${head}chose "${clip(shown[idx], 120)}" (shown as ${letter(idx)})${slider ? ` · confidence ${conf ?? "?"} %` : ""} · ${correct ? "RIGHT" : `WRONG (${key})`}${th}.${reminder}`,
		details,
	);
}

// ---------- set_mastery ----------

export const setMastery = defineTool({
	name: "set_mastery",
	label: "Set mastery",
	description:
		"Record the tested levels of an item in this run (basis: tested), with a short note and the attempts they rest on. For each level set to reached, every transitive prerequisite without a tested row for that level is marked reached (basis: inferred). Tested rows are never overwritten by inference. Re-renders the item notes.",
	parameters: Type.Object({
		run_id: Type.String(),
		item: Type.String({ description: "Item id or name" }),
		levels: Type.Array(
			Type.Object({
				level: Type.Integer({ minimum: 1, maximum: 3 }),
				reached: Type.Boolean(),
			}),
			{ minItems: 1, maxItems: 3 },
		),
		note: Type.String({ description: "Short Swedish note: what the evidence shows" }),
		attempt_ids: Type.Array(Type.String(), { description: "Attempts this rests on (from ask_mcq / ask_exercise; graded problem ids from grade_problem in grading runs)" }),
	}),
	async execute(_id, p) {
		const run = await getAnyActiveRun(p.run_id);
		const item = await resolveItem(p.item);
		const seen = new Set<number>();
		for (const l of p.levels) {
			if (!LEVELS.includes(l.level as Level)) throw new ToolError("level must be 1, 2 or 3.");
			if (seen.has(l.level)) throw new ToolError(`Level ${l.level} is listed twice.`);
			seen.add(l.level);
		}
		const attemptIds = [...new Set(p.attempt_ids.map((a) => a.trim()))];
		if (attemptIds.length) {
			const bad = attemptIds.filter((a) => !isUuid(a));
			if (bad.length) throw new ToolError(`Invalid attempt ids: ${bad.join(", ")}.`);
			const [quiz, exercise, graded] = await Promise.all([
				q<{ id: string }[]>(supabase.from("quiz_attempts").select("id").in("id", attemptIds), "quiz_attempts"),
				q<{ id: string }[]>(supabase.from("exercise_attempts").select("id").in("id", attemptIds), "exercise_attempts"),
				run.kind === "grading"
					? q<{ id: string }[]>(supabase.from("graded_problems").select("id").in("id", attemptIds), "graded_problems")
					: Promise.resolve([] as { id: string }[]),
			]);
			const found = [...quiz, ...exercise, ...graded];
			const missing = attemptIds.filter((a) => !found.some((f) => f.id === a));
			if (missing.length) throw new ToolError(`Unknown attempt ids: ${missing.join(", ")}.`);
		}

		const now = new Date().toISOString();
		const tested = p.levels.map((l) => ({
			item_id: item.id,
			level: l.level,
			reached: l.reached,
			basis: "tested" as const,
			note: p.note.trim() || null,
			...runColumns(run),
			attempt_ids: attemptIds,
			assessed_at: now,
		}));
		await q(supabase.from("item_mastery").upsert(tested, { onConflict: "item_id,level" }), "item_mastery");

		// Transitive inference to prerequisites without a tested row for that level.
		const reachedLevels = p.levels.filter((l) => l.reached).map((l) => l.level as Level);
		const inferred = new Map<string, Level[]>();
		if (reachedLevels.length) {
			const prereqs = [...transitivePrerequisites(await allEdges(), [item.id])].filter((id) => id !== item.id);
			const existing = await masteryOf(prereqs);
			const rows = [];
			for (const pid of prereqs) {
				for (const level of reachedLevels) {
					const cur = existing.find((m) => m.item_id === pid && m.level === level);
					if (cur?.basis === "tested") continue;
					rows.push({
						item_id: pid,
						level,
						reached: true,
						basis: "inferred" as const,
						note: `härledd från ${item.name}`,
						...runColumns(run),
						attempt_ids: [] as string[],
						assessed_at: now,
					});
					inferred.set(pid, [...(inferred.get(pid) ?? []), level]);
				}
			}
			if (rows.length) await q(supabase.from("item_mastery").upsert(rows, { onConflict: "item_id,level" }), "item_mastery");
		}

		await renderNotes({ items: [item.id, ...inferred.keys()] });
		const { items } = await loadGraph();
		const name = (id: string) => items.find((i) => i.id === id)?.name ?? id;
		const saved = p.levels
			.sort((a, b) => a.level - b.level)
			.map((l) => `${levelLabel(l.level)}: ${l.reached ? "reached" : "not reached"}`)
			.join(", ");
		const inf = [...inferred.entries()].map(([id, ls]) => `${name(id)} (${ls.join(", ")})`);
		return ok(`Saved ${item.name}: ${saved}.${inf.length ? `\nInferred (reached, basis inferred): ${inf.join("; ")}` : ""}`);
	},
});

// ---------- finish_calibration ----------

export const finishCalibration = defineTool({
	name: "finish_calibration",
	label: "Finish calibration",
	description:
		"Finish the run and store its summary (Swedish Markdown: per item what the user knows, the frontier, prerequisites to refresh and a suggested start for the Teacher). The summary is shown to the user in the chat; don't repeat it.",
	parameters: Type.Object({
		run_id: Type.String(),
		summary: Type.String({ description: "Swedish Markdown" }),
	}),
	async execute(_id, p) {
		const run = await getActiveRun(p.run_id);
		const summary = p.summary.trim();
		if (!summary) throw new ToolError("The summary must not be empty.");
		await q(
			supabase.from("calibration_runs").update({ status: "finished", summary, finished_at: new Date().toISOString() }).eq("id", run.id),
			"calibration_runs",
		);
		const { topics } = await loadGraph();
		const subject = await getSubjectById(run.subject_id);
		const topic = topics.find((t) => t.id === run.topic_id)?.name ?? "?";
		emitGraphChanged(subject.code);
		// details: the chat's summary box uses them for "Fortsätt med Teachern".
		return ok(`**${topic} · ${subject.code}**\n\n${summary}`, { subject: subject.code, topic });
	},
});

// ---------- difficulties ----------

export const addDifficulty = defineTool({
	name: "add_difficulty",
	label: "Add difficulty",
	description: "Add a concrete misconception/difficulty to an item (shown in its note under Svårigheter). Swedish, one sentence.",
	parameters: Type.Object({
		item: Type.String({ description: "Item id or name" }),
		text: Type.String({ description: "Swedish, one sentence" }),
		run_id: Type.Optional(Type.String({ description: "The calibration, teaching, drill or grading run it was found in" })),
	}),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const text = p.text.replace(/\s+/g, " ").trim();
		if (!text) throw new ToolError("The text must not be empty.");
		const run = p.run_id ? await getAnyRun(p.run_id) : undefined;
		const cols = run ? runColumns(run) : { run_id: null, teaching_run_id: null, drill_run_id: null, grading_run_id: null };
		const row = await q<{ id: string }>(
			supabase.from("item_difficulties").insert({ item_id: item.id, text, ...cols }).select("id").single(),
			"item_difficulties",
		);
		await renderNotes({ items: [item.id] });
		return ok(`Added difficulty [${row.id}] to ${item.name}.`);
	},
});

export const editDifficulty = defineTool({
	name: "edit_difficulty",
	label: "Edit difficulty",
	description: "Change the text of a difficulty.",
	parameters: Type.Object({ id: Type.String(), text: Type.String({ description: "Swedish, one sentence" }) }),
	async execute(_id, p) {
		const d = await getDifficulty(p.id);
		const text = p.text.replace(/\s+/g, " ").trim();
		if (!text) throw new ToolError("The text must not be empty.");
		await q(supabase.from("item_difficulties").update({ text, updated_at: new Date().toISOString() }).eq("id", d.id), "item_difficulties");
		await renderNotes({ items: [d.item_id] });
		return ok(`Updated difficulty [${d.id}].`);
	},
});

export const resolveDifficulty = defineTool({
	name: "resolve_difficulty",
	label: "Resolve difficulty",
	description: "Mark a difficulty as overcome (shown struck through with the date).",
	parameters: Type.Object({ id: Type.String() }),
	async execute(_id, p) {
		const d = await getDifficulty(p.id);
		if (d.resolved_at) return ok(`Difficulty [${d.id}] was already resolved ${localDate(d.resolved_at)}.`);
		const now = new Date().toISOString();
		await q(supabase.from("item_difficulties").update({ resolved_at: now, updated_at: now }).eq("id", d.id), "item_difficulties");
		await renderNotes({ items: [d.item_id] });
		return ok(`Resolved difficulty [${d.id}].`);
	},
});

export const deleteDifficulty = defineTool({
	name: "delete_difficulty",
	label: "Delete difficulty",
	description: "Delete a difficulty completely (use resolve_difficulty when it has been overcome).",
	parameters: Type.Object({ id: Type.String() }),
	async execute(_id, p) {
		const d = await getDifficulty(p.id);
		await q(supabase.from("item_difficulties").delete().eq("id", d.id), "item_difficulties");
		await renderNotes({ items: [d.item_id] });
		return ok(`Deleted difficulty [${d.id}] ("${d.text}").`);
	},
});

export const MASTERY_TOOLS = [
	startCalibration,
	getItemExamParts,
	setMastery,
	finishCalibration,
	addDifficulty,
	editDifficulty,
	resolveDifficulty,
	deleteDifficulty,
];

export const MASTERY_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [["ask_mcq", buildAskMcq]];
