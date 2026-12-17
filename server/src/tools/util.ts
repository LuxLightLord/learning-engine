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
