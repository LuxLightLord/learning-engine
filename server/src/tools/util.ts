import { Type } from "typebox";
import { truncate } from "../canvas/format.ts";

/** Text tool result, truncated to pi's output limits (with a hint when truncated). */
export function ok(text: string, details?: unknown) {
	return { content: [{ type: "text" as const, text: truncate(text) }], details };
}

/** Error shown to the model as a failed tool call. */
export class ToolError extends Error {}

/** String enum schema as plain {type: "string", enum: [...]} (works with every provider). */
export function stringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}
