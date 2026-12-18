import { useRef, useState } from "react";
import { MathEditor } from "./MathEditor.tsx";

/** State of a card's Thoughtbox, owned by the card. initial: a restored draft (drafts.ts); the card saves tb.value on change. */
export function useThoughtbox(_cardId: string, initial = "") {
	const [value, setValue] = useState(initial);
	const latest = useRef(value);
	latest.current = value;
	return { value, setValue, latest };
}
export type ThoughtboxState = ReturnType<typeof useThoughtbox>;

/** Thoughts as sent with the answer: trimmed, empty → null (P2). Markdown with `$…$` math. */
export const thoughtsOf = (tb: ThoughtboxState): string | null => tb.latest.current.trim() || null;

/** "Tankar" on an open card: an always-visible math editor (Archive/live-math-typing.md, phase 3). Enter = new line. */
export function Thoughtbox({ tb, disabled }: { tb: ThoughtboxState; disabled?: boolean }) {
	return (
		<div className="thoughtbox">
			<div className="thoughtbox-head">
				<span className="muted small">Tankar</span>
			</div>
			<MathEditor value={tb.value} setValue={tb.setValue} placeholder="Tänk högt (valfritt), Ctrl+M för matte" minRows={3} maxRows={10} disabled={disabled} />
		</div>
	);
}
