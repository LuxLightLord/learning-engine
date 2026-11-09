import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CANVAS_TOOLS } from "../canvas/tools.ts";
import { listTestRecords, saveTestRecord } from "./test.ts";
import { fetchWebpage } from "./web.ts";
import { readDocument } from "../documents/tools.ts";
import { GRAPH_TOOL_FACTORIES, GRAPH_TOOLS } from "../graph/tools.ts";
import { JOB_TOOL_FACTORIES, JOB_TOOLS } from "../jobs/tools.ts";
import { registerUpload } from "../uploads.ts";
import { MASTERY_TOOL_FACTORIES, MASTERY_TOOLS } from "../mastery/tools.ts";
import { TEACHING_TOOL_FACTORIES, TEACHING_TOOLS } from "../teaching/tools.ts";
import { REVIEW_TOOL_FACTORIES, REVIEW_TOOLS } from "../graph/review.ts";
import type { ExerciseAnswer, ExerciseCard, ExerciseResult, McqAnswer, McqCard, McqResult } from "../protocol.ts";

/** Interactive UI of a chat session (provided by the WebSocket connection). */
export interface ToolUi {
	/** Show a card and wait for the answer. Rejects on abort (signal), socket close or chat replaced. */
	askMcq(card: McqCard, signal?: AbortSignal): Promise<McqAnswer>;
	/** Show the result on an answered card. */
	showResult(id: string, result: McqResult): void;
	/** Show an exercise card and wait for the answer (same rejection rules as askMcq). */
	askExercise(card: ExerciseCard, signal?: AbortSignal): Promise<ExerciseAnswer>;
	/** Show (or update, after judge_exercise) the result on an exercise card. */
	showExerciseResult(id: string, result: ExerciseResult): void;
}

/** Per-session context for tools (e.g. which background job the session runs). */
export interface ToolContext {
	/** Set for headless job sessions (ExtractorDocument/ExtractorGraph). */
	jobId?: string;
	/** Set for chat sessions; headless sessions have no UI. */
	ui?: ToolUi;
	/**
	 * Chat sessions: complete_item asks for a fresh session once the current turn ends (the chat
	 * continues in a new Teacher session seeded with the run). label = what comes next.
	 */
	requestFreshSession?: (req: { subject: string; topic: string; label: string }) => void;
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
	saveTestRecord,
	listTestRecords,
	fetchWebpage,
	...CANVAS_TOOLS,
	readDocument,
	...GRAPH_TOOLS,
	...JOB_TOOLS,
	registerUpload,
	...MASTERY_TOOLS,
	...TEACHING_TOOLS,
	...REVIEW_TOOLS,
]);
for (const [name, build] of [
	...GRAPH_TOOL_FACTORIES,
	...JOB_TOOL_FACTORIES,
	...MASTERY_TOOL_FACTORIES,
	...TEACHING_TOOL_FACTORIES,
	...REVIEW_TOOL_FACTORIES,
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
