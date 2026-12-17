import type { PrototypePart } from "./useEngine.ts";

/** Sandbox prototype block (Plans/sandbox-plan.md step 4). */
export function PrototypeView({ part }: { part: PrototypePart }) {
	return <div className="prototype">[prototyp: {part.title}]</div>;
}
