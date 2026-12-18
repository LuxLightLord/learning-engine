/**
 * Worked examples in the Teacher's förklaring (Archive/worked-examples-plan.md): show_example shows the step player in the
 * chat and returns at once; every example is stored per item (worked_examples) with the user's state per step, so the
 * player is restored after a reload and the Teacher sees the item's earlier examples (get_item, start_teaching).
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { q, resolveItem } from "../graph/store.ts";
import type { ExampleContent, ExampleStepState, ExampleView } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import type { ToolContext } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { feedbackError } from "./exampleLines.ts";
import { CHOICE_OPTIONS, EXAMPLE_KINDS, MAX_EXPLAIN_PAUSES, MAX_STEPS, texError, validateExample } from "./exampleValidate.ts";
import { proseMath } from "./exampleTex.ts";
import { getActiveTeachingRun } from "./store.ts";

export const SHOW_EXAMPLE_TOOL = "show_example";
export const EXAMPLE_FEEDBACK_TOOL = "give_example_feedback";
export const ANSWER_STEP_TOOL = "answer_step_question";

/** A worked_examples row. */
export interface WorkedExample {
	id: string;
	item_id: string;
	teaching_run_id: string | null;
	created_at: string;
	content: ExampleContent;
	state: ExampleStepState[];
}

export async function getExample(id: string): Promise<WorkedExample> {
	if (!/^[0-9a-f-]{36}$/i.test(id.trim())) throw new ToolError(`Invalid example id "${id}".`);
	const rows = await q<WorkedExample[]>(supabase.from("worked_examples").select("*").eq("id", id.trim()), "worked_examples");
	if (!rows[0]) throw new ToolError(`Unknown example ${id}.`);
	return rows[0];
}

/** Set one step's state (step 1-based); returns the new state of that step. */
export async function setStepState(ex: WorkedExample, step: number, next: ExampleStepState): Promise<ExampleStepState> {
	const state = ex.content.steps.map((_, i) => (i === step - 1 ? next : (ex.state[i] ?? { questions: [] })));
	await q(supabase.from("worked_examples").update({ state }).eq("id", ex.id), "worked_examples");
	ex.state = state;
	return next;
}

/** Earlier examples listed per item (newest first). */
const EARLIER_MAX = 5;
const TASK_CLIP = 200;

const clip = (s: string, max: number) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The newest examples (at most 5) per item id. */
export async function earlierExamples(itemIds: string[]): Promise<Map<string, { title: string; task: string }[]>> {
	const out = new Map<string, { title: string; task: string }[]>();
	if (itemIds.length === 0) return out;
	const rows = await q<{ item_id: string; content: ExampleContent }[]>(
		supabase.from("worked_examples").select("item_id, content").in("item_id", itemIds).order("created_at", { ascending: false }),
		"worked_examples",
	);
	for (const r of rows) {
		const list = out.get(r.item_id) ?? [];
		if (list.length < EARLIER_MAX) list.push({ title: r.content.title, task: r.content.task });
		out.set(r.item_id, list);
	}
	return out;
}

/** "Earlier worked examples: <title> — <task>; …" for an item (undefined: none). */
export function earlierLine(list: { title: string; task: string }[] | undefined): string | undefined {
	if (!list?.length) return undefined;
	return `Earlier worked examples (newest first): ${list.map((e) => `${clip(e.title, 80)} — ${clip(e.task, TASK_CLIP)}`).join("; ")}`;
}

const proseDesc = "Swedish, Markdown + $…$ math";
const lineSchema = Type.Union([
	Type.String({ description: "Display LaTeX (no $), with \\hl{…} / \\hlb{…} on what changes" }),
	Type.Object({ note: Type.String({ description: `A prose line: ${proseDesc}` }) }),
	Type.Object({
		cols: Type.Array(Type.String(), { minItems: 2, maxItems: 2, description: 'Two columns (with columns): each a display LaTeX string, or prose when it starts with "!"' }),
	}),
]);
const pauseSchema = Type.Union([
	Type.Object({ kind: Type.Literal("explain"), prompt: Type.String({ description: `What the user should explain (what the step does and why); ${proseDesc}` }) }),
	Type.Object({
		kind: Type.Literal("choice"),
		prompt: Type.String({ description: proseDesc }),
		options: Type.Array(
			Type.Object({
				text: Type.String({ description: proseDesc }),
				correct: Type.Boolean(),
				explanation: Type.String({ description: `Why this option is right or wrong (shown for every option after the answer); ${proseDesc}` }),
			}),
			{ minItems: CHOICE_OPTIONS.min, maxItems: CHOICE_OPTIONS.max, description: `${CHOICE_OPTIONS.min}–${CHOICE_OPTIONS.max} options, exactly one correct` },
		),
	}),
]);

function buildShowExample(ctx: ToolContext) {
	return defineTool({
		name: SHOW_EXAMPLE_TOOL,
		label: "Show example",
		description: [
			"Show an animated worked example (a step player) in the chat. Returns at once; continue writing the förklaring after it.",
			`The player shows the task, then the steps one at a time (1–${MAX_STEPS}): each step has a short subgoal label, board lines that appear one by one (earlier steps stay visible, dimmed) and a Varför? box with the step's why. In step LaTeX mark what changes with \\hl{…} (blue) and a second thing with \\hlb{…} (orange); never \\htmlClass.`,
			'A line is a display LaTeX string (no $), {"note": "…"} (prose with $…$) or {"cols": ["…", "…"]} (two columns side by side, with columns = the two headings; a cell starting with "!" is prose). A step may start a section (section: a heading, e.g. counterexamples after the application).',
			`Pauses: a step's pause stops the player there until the user answers or skips. {"kind": "explain", "prompt"}: the user explains in free text (at most ${MAX_EXPLAIN_PAUSES} per example). {"kind": "choice", "prompt", "options": [{"text", "correct", "explanation"}]}: ${CHOICE_OPTIONS.min}–${CHOICE_OPTIONS.max} options, exactly one correct, every option explained; marked at once in the player.`,
			"Every LaTeX string is checked: an error names the step and line; fix it and call again. The user can ask about a step; that is answered elsewhere.",
		].join(" "),
		parameters: Type.Object({
			run_id: Type.String({ description: "The teaching run" }),
			item: Type.String({ description: "Item id or name (must be in the run's lesson plan)" }),
			title: Type.String({ description: `Short title, e.g. "Exempel: Leibniz kriterium"; ${proseDesc}` }),
			task: Type.String({ description: `The problem / what the example shows; ${proseDesc}` }),
			kind: stringEnum(EXAMPLE_KINDS, { description: "method: a problem solved step by step; theorem: apply it, then counterexamples per condition; definition: example and non-example side by side" }),
			columns: Type.Optional(Type.Array(Type.String(), { minItems: 2, maxItems: 2, description: `Two column headings (definitions: example / non-example); ${proseDesc}` })),
			steps: Type.Array(
				Type.Object({
					label: Type.String({ description: `Subgoal label, short; ${proseDesc}` }),
					lines: Type.Array(lineSchema, { minItems: 1 }),
					why: Type.String({ description: `Why this step (the Varför? box); ${proseDesc}` }),
					section: Type.Optional(Type.String({ description: `A section heading before this step; ${proseDesc}` })),
					pause: Type.Optional(pauseSchema),
				}),
				{ minItems: 1, maxItems: MAX_STEPS },
			),
		}),
		async execute(toolCallId, p) {
			const ui = ctx.ui;
			if (!ui) throw new ToolError("show_example needs the web chat (no UI in this session).");
			const run = await getActiveTeachingRun(p.run_id);
			const item = await resolveItem(p.item);
			if (!run.plan.some((e) => e.item_id === item.id)) throw new ToolError(`${item.name} is not in the lesson plan of run ${run.id}.`);
			const content = validateExample(p);
			const state: ExampleStepState[] = content.steps.map(() => ({ questions: [] }));
			const row = await q<{ id: string }>(
				supabase.from("worked_examples").insert({ item_id: item.id, teaching_run_id: run.id, content, state }).select("id").single(),
				"worked_examples",
			);
			const view: ExampleView = { id: row.id, tool_call_id: toolCallId, item: item.name, ...content, state };
			ui.showExample(view);
			const pauses = content.steps.flatMap((s, i) => (s.pause ? [`step ${i + 1} (${s.pause.kind})`] : []));
			return ok(
				`Example ${row.id} shown (${content.steps.length} steps).${pauses.length ? ` Pauses: ${pauses.join(", ")}.` : ""} Continue the förklaring.`,
				{ example_id: row.id },
			);
		},
	});
}

const VERDICTS = ["rätt", "delvis", "fel"] as const;

function buildGiveExampleFeedback(ctx: ToolContext) {
	return defineTool({
		name: EXAMPLE_FEEDBACK_TOOL,
		label: "Give example feedback",
		description:
			"Feedback on the user's explanation of a pause step, shown under the step in the player (verdict + 1–3 Swedish sentences: what was right, what was missing, above all the why). Call it last and alone; it ends the turn.",
		parameters: Type.Object({
			example_id: Type.String({ description: "The example id from show_example / the [Exempel …] prompt" }),
			step: Type.Integer({ minimum: 1, description: "The step number (1-based, as in \"steg N\")" }),
			verdict: stringEnum(VERDICTS, { description: "rätt / delvis (partly right) / fel" }),
			feedback: Type.String({ description: "Swedish, Markdown + $…$ math, 1–3 sentences" }),
		}),
		async execute(_id, p) {
			const ui = ctx.ui;
			if (!ui) throw new ToolError("give_example_feedback needs the web chat (no UI in this session).");
			const ex = await getExample(p.example_id);
			const err = feedbackError(ex.content, ex.state, p.step, p.feedback);
			if (err) throw new ToolError(err);
			const { pending: _p, ...cur } = ex.state[p.step - 1]!;
			const next = await setStepState(ex, p.step, { ...cur, verdict: p.verdict, feedback: p.feedback.trim() });
			ui.updateExample(ex.id, p.step, next);
			return ok(`Feedback shown under step ${p.step}.`, { example_id: ex.id, step: p.step }, true);
		},
	});
}

function buildAnswerStepQuestion(ctx: ToolContext) {
	return defineTool({
		name: ANSWER_STEP_TOOL,
		label: "Answer step question",
		description:
			"Only in a step-question session: answer the user's question about one step (Swedish, Markdown + LaTeX, short) and give a one-sentence trace for the main conversation.",
		parameters: Type.Object({
			answer: Type.String({ description: "Swedish, Markdown + $…$ math, short; shown under the step" }),
			trace: Type.String({ description: "One Swedish sentence for the main conversation: what the user asked about and the gist of the answer" }),
		}),
		async execute(_id, p) {
			if (!ctx.side) throw new ToolError("answer_step_question only works in a step-question session.");
			const answer = p.answer.trim();
			const trace = p.trace.trim();
			if (!answer) throw new ToolError("The answer must not be empty.");
			if (!trace) throw new ToolError("The trace must not be empty.");
			for (const m of proseMath(answer)) {
				const e = texError(m.tex, m.display);
				if (e) throw new ToolError(`LaTeX error in $${m.tex}$: ${e}`);
			}
			ctx.side.answer(answer, trace);
			return ok("Answer shown under the step.", undefined, true);
		},
	});
}

export const EXAMPLE_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [
	[SHOW_EXAMPLE_TOOL, buildShowExample],
	[EXAMPLE_FEEDBACK_TOOL, buildGiveExampleFeedback],
	[ANSWER_STEP_TOOL, buildAnswerStepQuestion],
];
