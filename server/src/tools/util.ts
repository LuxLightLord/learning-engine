import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { truncate } from "../canvas/format.ts";

/**
 * Text tool result, truncated to pi's output limits (with a hint when truncated). terminate: end the turn after this
 * tool batch (pi only ends it when every result in the batch terminates).
 */
export function ok(text: string, details?: unknown, terminate?: boolean) {
	return { content: [{ type: "text" as const, text: truncate(text) }], details, ...(terminate ? { terminate: true } : {}) };
}

/** Error shown to the model as a failed tool call. */
export class ToolError extends Error {}

/** String enum schema as plain {type: "string", enum: [...]} (works with every provider). */
export function stringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

/**
 * Every tool but `only` refuses when called; the definitions (name, description, schema) stay the same, so a session
 * with them sends the same request as the main session and the prompt cache hits (the step-question side session).
 */
export function onlyTool(tools: ToolDefinition[], only: string | undefined): ToolDefinition[] {
	if (!only) return tools;
	return tools.map((t) =>
		t.name === only
			? t
			: ({
					...t,
					execute: async () => {
						throw new ToolError(`Only ${only} works in this session.`);
					},
				} as ToolDefinition),
	);
}
