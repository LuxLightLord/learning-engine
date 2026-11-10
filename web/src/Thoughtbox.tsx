import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cancel, isRecordingInto, registerCardTarget, useDictation } from "./dictation.ts";
import { MicButton } from "./MicButton.tsx";
import { useTextTarget } from "./useTextTarget.ts";

const MAX_ROWS = 10;

/** State of a card's Thoughtbox, owned by the card (it reads the latest text after stop()). */
export function useThoughtbox(cardId: string) {
	const [value, setValue] = useState("");
	const ref = useRef<HTMLTextAreaElement>(null);
	const { target, latest } = useTextTarget(`thoughts:${cardId}`, ref, value, setValue);
	return { value, setValue, ref, target, latest };
}
export type ThoughtboxState = ReturnType<typeof useThoughtbox>;

/** Thoughts as sent with the answer: trimmed, empty → null (P2). */
export const thoughtsOf = (tb: ThoughtboxState): string | null => tb.latest.current.trim() || null;

/**
 * "Tankar" on an open card: an always-visible text area with 🎤 (W4). While mounted it is the open-card
 * target for Alt+M (newest card wins). Unmounting (the card was answered/aborted) cancels its recording (P5).
 */
export function Thoughtbox({ tb, disabled }: { tb: ThoughtboxState; disabled?: boolean }) {
	const d = useDictation();
	const { target, ref, value, setValue } = tb;

	useEffect(() => {
		const off = registerCardTarget(target);
		return () => {
			off();
			if (isRecordingInto(target.id)) cancel();
		};
	}, [target]);

	// Auto-grow from 3 up to ~10 rows.
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const line = parseFloat(getComputedStyle(el).lineHeight) || 20;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight + 2, line * MAX_ROWS + 18)}px`;
	}, [value, ref]);

	const mine = d.status !== "idle" && d.targetId === target.id;
	return (
		<div className="thoughtbox">
			<div className="thoughtbox-head">
				<span className="muted small">Tankar</span>
				<MicButton target={target} disabled={disabled} />
			</div>
			<textarea
				ref={ref}
				value={value}
				onChange={(ev) => setValue(ev.target.value)}
				lang="sv"
				spellCheck={true}
				placeholder="Tänk högt (valfritt): tala med 🎤 / Alt+M eller skriv"
				rows={3}
			/>
			{mine && d.interim && <div className="interim">{d.interim}</div>}
		</div>
	);
}
