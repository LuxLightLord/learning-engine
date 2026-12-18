/**
 * give_feedback (Archive/conversation-flow-plan.md 1.1): the only channel for feedback on a card. Shows the feedback
 * box under the card, judges / re-judges the attempt, and may ask one follow-up question that waits for the answer.
 * The rules come from the attempt's run (D1): drill → required, a level, ends the turn; teaching → required, no
 * level, ends the turn; calibration → optional, no level, never ends the turn.
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadGraph, q } from "../graph/store.ts";
import { findQuizAttempt } from "../mastery/store.ts";
import type { DrillDifficulty, FollowUpView } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import type { CardRestore, ToolContext, ToolUi } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { applyJudgements, applyMcqKey, mcqKeyIndex } from "./rejudge.ts";
import { DIFFICULTY_SV, DIFFICULTY_SV_VALUES, difficultyFromSv, findExerciseAttempt, getAnyActiveRun } from "./store.ts";
import { cardResult, overallText, summarize } from "./tools.ts";

export const FEEDBACK_TOOL = "give_feedback";

/** The run kinds an attempt can belong to (grading runs have no card attempts). */
export type FeedbackRunKind = "drill" | "teaching" | "calibration";

/** The user's answer to a follow-up: text, or skipped with Hoppa över / Nästa uppgift. */
export type FollowUpAnswer = { text: string } | { skipped: "hoppa" | "next" };

/** give_feedback's state while its follow-up waits (saved for card restore). */
export interface FollowUpState {
	attempt_id: string;
	run_id: string;
	run_kind: FeedbackRunKind;
	question: string;
}

/** Feedback on drill and teaching attempts ends the turn (D2). */
const ends = (kind: FeedbackRunKind) => kind !== "calibration";
const letter = (i: number) => String.fromCharCode(65 + i);

/** The Stop text of a waiting follow-up (D6); also the restored follow-up's "not answered" text. */
export const FOLLOW_UP_STOPPED = "Stopped by the user before the follow-up was answered.";

function buildGiveFeedback(ctx: ToolContext) {
	return defineTool({
		name: FEEDBACK_TOOL,
		label: "Give feedback",
		description: [
			"Show your feedback on an answered card (ask_mcq / ask_exercise) in a feedback box under the card. This is the only channel for feedback on a card: the user doesn't see your thinking, and card feedback is never written as chat text.",
			"Rules come from the attempt's run: drill attempts: required after every card, comment never empty, next_difficulty + reason required (the recommended level is preselected in the drill bar). Teaching attempts: required after every card, comment never empty, no level. Calibration attempts: optional, no level.",
			"In drill and teaching runs the call ends your turn, unless you ask a follow_up: then the box waits for the user's answer and the tool returns it, and you reply with give_feedback again on the same attempt. If the user skips the follow-up (Hoppa över / Nästa uppgift), the tool says so and the turn ends. In calibration runs the call never ends the turn.",
			"Call it last and alone in its step: record (set_mastery, add_difficulty, notes) in an earlier step.",
			"Judging: exercise parts marked needs_judgement must all be judged in judgements (strictly: equivalent to the key and in the asked form). Judgements may also override any decided part (also SymPy's), e.g. after a justified objection; the card updates and the attempt counts with the new judgement. For an MCQ, mcq_key (the right option's shown letter) changes the key: the attempt is then judged against it. Judgement changes are shown as ↻ lines in the box.",
		].join(" "),
		parameters: Type.Object({
			attempt_id: Type.String({ description: "The attempt id from ask_mcq / ask_exercise" }),
			comment: Type.String({ description: "Swedish, Markdown + LaTeX; shown in the box" }),
			judgements: Type.Optional(
				Type.Array(
					Type.Object({
						part: Type.Integer({ minimum: 1, description: "Part number, 1-based" }),
						correct: Type.Boolean(),
						note: Type.String({ description: "Swedish, short: why it is right/wrong (shown on the card)" }),
					}),
					{ minItems: 1, description: "Exercise attempts only: every needs_judgement part, and any part whose judgement you change" },
				),
			),
			mcq_key: Type.Optional(Type.String({ description: "MCQ attempts only, only to re-judge: the right option's shown letter (A–E)" })),
			next_difficulty: Type.Optional(
				stringEnum(DIFFICULTY_SV_VALUES, { description: "Drill attempts only (required there): the level you recommend for the next card" }),
			),
			reason: Type.Optional(Type.String({ description: "Drill attempts only (required there): one short Swedish sentence, why that level" })),
			follow_up: Type.Optional(Type.String({ description: "One short Swedish question; the box waits for the user's answer" })),
		}),
		async execute(toolCallId, p, signal) {
			const ui = ctx.ui;
			if (!ui) throw new ToolError("give_feedback needs the web chat (no UI in this session).");
			const ex = await findExerciseAttempt(p.attempt_id);
			const quiz = ex ? undefined : await findQuizAttempt(p.attempt_id);
			if (!ex && !quiz) throw new ToolError(`Unknown attempt ${p.attempt_id} (use the attempt id from ask_mcq / ask_exercise).`);
			const runId = ex ? (ex.drill_run_id ?? ex.teaching_run_id) : (quiz!.drill_run_id ?? quiz!.teaching_run_id ?? quiz!.run_id);
			if (!runId) throw new ToolError(`Attempt ${p.attempt_id} has no run.`);
			const run = await getAnyActiveRun(runId);
			if (run.kind === "grading") throw new ToolError("give_feedback is not for grading runs.");
			const kind: FeedbackRunKind = run.kind;
			const attemptId = (ex ?? quiz)!.id;

			// D1: the rules per run kind.
			const comment = p.comment.trim();
			if (!comment && kind !== "calibration") throw new ToolError("The comment must not be empty.");
			let next: DrillDifficulty | undefined;
			const reason = p.reason?.trim() || undefined;
			if (kind === "drill") {
				if (!p.next_difficulty) throw new ToolError(`next_difficulty is required for drill attempts (${DIFFICULTY_SV_VALUES.join(", ")}).`);
				if (!reason) throw new ToolError("reason is required for drill attempts (one short Swedish sentence).");
				next = difficultyFromSv(p.next_difficulty);
			} else if (p.next_difficulty || p.reason) throw new ToolError("next_difficulty and reason are only for drill attempts; leave them out.");
			if (p.mcq_key !== undefined && !quiz) throw new ToolError("mcq_key is only for MCQ attempts.");
			if (p.judgements !== undefined && !ex) throw new ToolError("judgements are only for exercise attempts.");
			const followUp = p.follow_up?.trim() || null;

			// Judging (steps 3–5).
			const rejudge: string[] = [];
			const changes: string[] = [];
			if (ex) {
				const undecided = (ex.parts ?? []).some((x) => x.answer !== null && x.checked_by === null);
				if (p.judgements?.length || undecided) {
					if (ex.answer === null || !ex.parts) throw new ToolError("This attempt is a \"Vet inte\"; there is nothing to judge.");
					const labels = ex.exercises.answer_parts.map((k) => k.label);
					const r = applyJudgements(ex.parts, labels, p.judgements ?? []);
					const s = summarize(r.parts);
					await q(
						supabase.from("exercise_attempts").update({ parts: r.parts, correct: s.correct, checked_by: s.checked_by, check_note: s.check_note }).eq("id", ex.id),
						"exercise_attempts",
					);
					rejudge.push(...r.rejudge);
					changes.push(`Attempt judged: ${overallText(r.parts)}.`);
					const cardId = ui.cardIdForAttempt(ex.id);
					if (cardId) {
						const item = (await loadGraph()).items.find((i) => i.id === ex.exercises.item_id)?.name ?? "?";
						const base = { keys: ex.exercises.answer_parts.map((k) => ({ label: k.label, display: k.display })), solution: ex.exercises.solution, item };
						ui.showExerciseResult(cardId, cardResult(base, r.parts), ex.id);
					}
				}
			} else if (quiz && p.mcq_key !== undefined) {
				const r = applyMcqKey(quiz, mcqKeyIndex(p.mcq_key, quiz.options.length));
				if (r.changed) {
					await q(supabase.from("quiz_attempts").update({ correct_index: r.correct_index, correct: r.correct }).eq("id", quiz.id), "quiz_attempts");
					rejudge.push(...r.rejudge);
					changes.push(`Key changed to ${letter(r.correct_index)}: the attempt is now ${r.correct === null ? "VET INTE" : r.correct ? "RIGHT" : "WRONG"}.`);
					const cardId = ui.cardIdForAttempt(quiz.id);
					if (cardId) {
						const item = (await loadGraph()).items.find((i) => i.id === quiz.item_id)?.name ?? "?";
						ui.showResult(cardId, { correct_index: r.correct_index, explanation: quiz.explanation ?? "", item, level: quiz.level }, quiz.id);
					}
				}
			}

			ui.showFeedback({
				id: toolCallId,
				attempt_id: attemptId,
				comment,
				rejudge: rejudge.length ? rejudge : null,
				follow_up: followUp ? { question: followUp, state: "waiting" } : null,
				...(next ? { next_difficulty: next, reason } : {}),
				continue_button: kind === "teaching",
			});
			const details = { attempt_id: attemptId, run_kind: kind };
			const head = [...changes, next ? `Recommended: ${DIFFICULTY_SV[next]}.` : ""].filter(Boolean).join(" ");
			if (!followUp) return ok(`Feedback shown.${head ? ` ${head}` : ""}`, details, ends(kind));

			const state: FollowUpState = { attempt_id: attemptId, run_id: run.run.id, run_kind: kind, question: followUp };
			const restore: CardRestore = { tool: "give_feedback", state, askedAt: new Date() };
			let answer: FollowUpAnswer;
			try {
				answer = await ui.askFollowUp(toolCallId, signal, restore);
			} catch (err) {
				throw new ToolError((err as Error).message);
			}
			return finishFollowUp(toolCallId, state, answer, ui);
		},
	});
}

/** give_feedback's second half: close the box's follow-up and return the answer (or the skip) to the model. */
export async function finishFollowUp(id: string, s: FollowUpState, answer: FollowUpAnswer, ui: ToolUi) {
	const details = { attempt_id: s.attempt_id, run_kind: s.run_kind };
	if ("text" in answer) {
		const text = answer.text.trim();
		if (!text) throw new ToolError("Empty follow-up answer from the UI.");
		const view: FollowUpView = { question: s.question, state: "answered", answer: text };
		ui.updateFeedback(id, view);
		// Calibration: the answer is evidence and feedback stays optional (P3).
		const next =
			s.run_kind === "calibration" ? "Use it as evidence and continue (a reply with give_feedback is optional)." : "Reply with give_feedback on the same attempt.";
		return ok(`The user answered the follow-up: "${text}". ${next}`, details);
	}
	const next = answer.skipped === "next";
	ui.updateFeedback(id, { question: s.question, state: next ? "next" : "skipped" });
	return ok(`The user skipped the follow-up question (${next ? "Nästa uppgift" : "Hoppa över"}).`, details, ends(s.run_kind));
}

export const FEEDBACK_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [[FEEDBACK_TOOL, buildGiveFeedback]];
