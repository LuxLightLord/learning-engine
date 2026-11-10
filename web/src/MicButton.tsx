import { type DictationTarget, toggle, useDictation } from "./dictation.ts";

/** 🎤 toggle for one dictation target: red while recording, "…" while finishing, with a level bar (P3). */
export function MicButton({ target, disabled }: { target: DictationTarget; disabled?: boolean }) {
	const d = useDictation();
	const mine = d.status !== "idle" && d.targetId === target.id;
	return (
		<span className="mic-wrap">
			<button
				type="button"
				className={`mic ${mine ? `mic-${d.status}` : ""}`}
				disabled={disabled}
				title="Diktera (Alt+M, avbryt Alt+N)"
				// Keep the focus (and cursor) in the text field.
				onMouseDown={(ev) => ev.preventDefault()}
				onClick={() => toggle(target)}
			>
				{mine && d.status === "stopping" ? "…" : "🎤"}
			</button>
			{mine && (
				<span className="mic-level">
					<span style={{ width: `${Math.round(d.level * 100)}%` }} />
				</span>
			)}
		</span>
	);
}
