import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CANVAS_TOOLS } from "../canvas/tools.ts";
import { fetchWebpage } from "./web.ts";
import { readDocument } from "../documents/tools.ts";
import { GRAPH_TOOL_FACTORIES, GRAPH_TOOLS } from "../graph/tools.ts";
import { JOB_TOOL_FACTORIES, JOB_TOOLS } from "../jobs/tools.ts";
import { registerUpload } from "../uploads.ts";
import { MASTERY_TOOL_FACTORIES, MASTERY_TOOLS } from "../mastery/tools.ts";
import { TEACHING_TOOL_FACTORIES, TEACHING_TOOLS } from "../teaching/tools.ts";
import { DRILL_TOOLS } from "../teaching/drill.ts";
import { REVIEW_TOOL_FACTORIES, REVIEW_TOOLS } from "../graph/review.ts";
import { GRADING_TOOL_FACTORIES, GRADING_TOOLS } from "../grading/tools.ts";
import { MEMORIZE_TOOL_FACTORIES, MEMORIZE_TOOLS } from "../memorize/tools.ts";
import { FEEDBACK_TOOL_FACTORIES, type FollowUpAnswer } from "../teaching/feedback.ts";
import { EXAMPLE_TOOL_FACTORIES } from "../teaching/examples.ts";
import type {
	ExerciseAnswer,
	ExerciseCard,
	ExampleStepState,
	ExampleView,
	ExerciseResult,
	FeedbackBox,
	FollowUpView,
	McqAnswer,
	McqCard,
	McqResult,
	WrittenAnswer,
	WrittenCard,
} from "../protocol.ts";
import type { CardTool } from "../chats/cards.ts";

/** What a card needs to be finished after a restart (Archive/card-restore.md §B): saved with the card. */
export interface CardRestore {
	tool: CardTool;
	/** The tool's finish state (finishMcq / finishExercise / finishWritten / finishFollowUp). */
	state: unknown;
	askedAt: Date;
}

/** Times of a card answer; restored: answered after a restart (answer_ms is stored as null). */
export interface FinishOpts {
	askedAt: Date;
	answeredAt: Date;
	restored: boolean;
}

/** Interactive UI of a chat session (provided by the WebSocket connection). */
export interface ToolUi {
	/** Show a card and wait for the answer. Rejects on abort (signal), socket close or chat replaced. */
	askMcq(card: McqCard, signal: AbortSignal | undefined, restore: CardRestore): Promise<McqAnswer>;
	/** Show the result on an answered card (again after a re-judge). attemptId: the stored attempt. */
	showResult(id: string, result: McqResult, attemptId?: string): void;
	/** Show an exercise card and wait for the answer (same rejection rules as askMcq). */
	askExercise(card: ExerciseCard, signal: AbortSignal | undefined, restore: CardRestore): Promise<ExerciseAnswer>;
	/** Show (or update, after give_feedback) the result on an exercise card. attemptId: the stored attempt. */
	showExerciseResult(id: string, result: ExerciseResult, attemptId?: string): void;
	/** Show give_feedback's box under the card. */
	showFeedback(box: FeedbackBox): void;
	/** Update the box's follow-up (answered / skipped / stopped). */
	updateFeedback(id: string, followUp: FollowUpView): void;
	/** Wait for the answer to the box's follow-up (the box is already shown). Same rejection rules as askMcq. */
	askFollowUp(id: string, signal: AbortSignal | undefined, restore: CardRestore): Promise<FollowUpAnswer>;
	/** The card id (tool call id) that shows this attempt in the open chat, if any. */
	cardIdForAttempt(attemptId: string): string | undefined;
	/** Show the Grader's tenta card and wait for the photos (same rejection rules as askMcq). */
	askWritten(card: WrittenCard, signal: AbortSignal | undefined, restore: CardRestore): Promise<WrittenAnswer>;
	/** show_example: the worked-example player (Archive/worked-examples-plan.md). */
	showExample(view: ExampleView): void;
	/** A step of a shown example got a new state (step: 1-based). */
	updateExample(id: string, step: number, state: ExampleStepState): void;
	/** A free grading run was opened in this chat (closed when a new chat starts). */
	trackFreeRun?(runId: string): void;
}

/** Per-session context for tools (e.g. which background job the session runs). */
export interface ToolContext {
	/** Set for headless job sessions (ExtractorDocument/ExtractorGraph). */
	jobId?: string;
	/** Set for chat sessions; headless sessions have no UI. */
	ui?: ToolUi;
	/** Set for a worked example's step-question side session (answer_step_question hands its answer here). */
	side?: { answer(answer: string, trace: string): void };
}

/** A tool, or a factory that builds it for a session's context. */
type ToolEntry = { name: string; build: (ctx: ToolContext) => ToolDefinition };

// biome-ignore lint: ToolDefinition generics differ per tool
type AnyTool = ToolDefinition<any, any>;

const entries: ToolEntry[] = [];

/** Register static tools (same definition for every session). */
export function registerTools(tools: AnyTool[]): void {
	for (const t of tools) entries.push({ name: t.name, build: () => t });
}

/** Register a tool whose definition depends on the session context. */
export function registerToolFactory(name: string, build: (ctx: ToolContext) => AnyTool): void {
	entries.push({ name, build });
}

registerTools([
	fetchWebpage,
	...CANVAS_TOOLS,
	readDocument,
	...GRAPH_TOOLS,
	...JOB_TOOLS,
	registerUpload,
	...MASTERY_TOOLS,
	...TEACHING_TOOLS,
	...DRILL_TOOLS,
	...REVIEW_TOOLS,
	...GRADING_TOOLS,
	...MEMORIZE_TOOLS,
]);
for (const [name, build] of [
	...GRAPH_TOOL_FACTORIES,
	...JOB_TOOL_FACTORIES,
	...MASTERY_TOOL_FACTORIES,
	...TEACHING_TOOL_FACTORIES,
	...FEEDBACK_TOOL_FACTORIES,
	...EXAMPLE_TOOL_FACTORIES,
	...REVIEW_TOOL_FACTORIES,
	...GRADING_TOOL_FACTORIES,
	...MEMORIZE_TOOL_FACTORIES,
])
	registerToolFactory(name, build);

/** Built-in pi tools that may be named in agent frontmatter (they run with cwd = vault). */
export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"] as const;

function byName(name: string): ToolEntry | undefined {
	return entries.find((e) => e.name === name);
}

export function isKnownTool(name: string): boolean {
	return byName(name) !== undefined || (BUILTIN_TOOLS as readonly string[]).includes(name);
}

/** Custom tool definitions for the given names (built-in names are skipped). */
export function customToolsFor(names: string[], ctx: ToolContext = {}): ToolDefinition[] {
	return names.flatMap((n) => {
		const e = byName(n);
		return e ? [e.build(ctx)] : [];
	});
}
