import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CANVAS_TOOLS } from "../canvas/tools.ts";
import { listTestRecords, saveTestRecord } from "./test.ts";
import { fetchWebpage } from "./web.ts";
import { readDocument } from "../documents/tools.ts";
import { GRAPH_TOOL_FACTORIES, GRAPH_TOOLS } from "../graph/tools.ts";
import { JOB_TOOL_FACTORIES, JOB_TOOLS } from "../jobs/tools.ts";
import { registerUpload } from "../uploads.ts";

/** Per-session context for tools (e.g. which background job the session runs). */
export interface ToolContext {
	/** Set for headless job sessions (ExtractorDocument/ExtractorGraph). */
	jobId?: string;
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

registerTools([saveTestRecord, listTestRecords, fetchWebpage, ...CANVAS_TOOLS, readDocument, ...GRAPH_TOOLS, ...JOB_TOOLS, registerUpload]);
for (const [name, build] of [...GRAPH_TOOL_FACTORIES, ...JOB_TOOL_FACTORIES]) registerToolFactory(name, build);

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
