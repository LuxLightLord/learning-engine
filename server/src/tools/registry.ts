import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { listTestRecords, saveTestRecord } from "./test.ts";

/** Custom Engine tools, by name. Add new tools here. */
const CUSTOM_TOOLS: ToolDefinition[] = [saveTestRecord, listTestRecords];
const CUSTOM_BY_NAME = new Map(CUSTOM_TOOLS.map((t) => [t.name, t]));

/** Built-in pi tools that may be named in agent frontmatter (they run with cwd = vault). */
export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"] as const;

export function isKnownTool(name: string): boolean {
	return CUSTOM_BY_NAME.has(name) || (BUILTIN_TOOLS as readonly string[]).includes(name);
}

/** Custom tool definitions for the given names (built-in names are skipped). */
export function customToolsFor(names: string[]): ToolDefinition[] {
	return names.flatMap((n) => CUSTOM_BY_NAME.get(n) ?? []);
}
