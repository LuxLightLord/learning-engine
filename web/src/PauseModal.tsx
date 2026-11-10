import { useEffect, useRef, useState } from "react";

/** Points with a Swedish decimal comma, without unit: 2.5 → "2,5". */
export const fmtNum = (n: number) => String(n).replace(".", ",");

/**
 * Pause reminder modal (from Lin_Alg): opens when the points of the last hour reach the threshold.
 * "Jag har tagit en paus" resets the count; "Senare" only closes it. It doesn't stop the agent.
 */
export function PauseModal({ points, onTaken, onLater }: { points: number; onTaken: () => void; onLater: () => void }) {
	return (
		<div className="pause-overlay">
			<div className="pause-modal" role="dialog" aria-modal="true">
				<p>
					💧 Du har gjort <strong>{fmtNum(points)} p</strong> den senaste timmen — ta en kort paus och drick lite vatten!
				</p>
				<div className="pause-actions">
					<button className="send" onClick={onTaken}>
						Jag har tagit en paus
					</button>
					<button onClick={onLater}>Senare</button>
				</div>
			</div>
		</div>
	);
}

/**
 * Header item "💧 7/10 p". Click → popover with the threshold and "Jag har tagit en paus". Orange with an
 * inline pause button when over the threshold and the modal was dismissed ("Senare").
 */
export function PauseBadge({
	points,
	threshold,
	reminding,
	disabled,
	onSetThreshold,
	onTaken,
}: {
	points: number;
	threshold: number;
	/** Over the threshold and the modal was dismissed. */
	reminding: boolean;
	disabled: boolean;
	onSetThreshold: (n: number) => void;
	onTaken: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState(String(threshold));
	const root = useRef<HTMLDivElement>(null);

	useEffect(() => setDraft(String(threshold)), [threshold]);

	// Close the popover on a click outside it.
	useEffect(() => {
		if (!open) return;
		const onDown = (ev: MouseEvent) => {
			if (root.current && !root.current.contains(ev.target as Node)) setOpen(false);
		};
		window.addEventListener("mousedown", onDown);
		return () => window.removeEventListener("mousedown", onDown);
	}, [open]);

	/** Save a valid integer ≥ 1; otherwise restore the current threshold. */
	const commit = () => {
		const n = Number(draft);
		if (Number.isInteger(n) && n >= 1) {
			if (n !== threshold) onSetThreshold(n);
		} else setDraft(String(threshold));
	};

	return (
		<div className={`pause-badge ${reminding ? "reminding" : ""}`} ref={root}>
			<button className="pause-badge-label" onClick={() => setOpen((o) => !o)} title="Pauspåminnelse">
				💧 {fmtNum(points)}/{threshold} p{reminding && " · ta en paus"}
			</button>
			{reminding && (
				<button className="pause-badge-take" onClick={onTaken} disabled={disabled}>
					Jag har tagit en paus
				</button>
			)}
			{open && (
				<div className="pause-popover">
					<label>
						Pauspåminnelse efter (p inom 1 h)
						<input
							type="number"
							min={1}
							step={1}
							value={draft}
							disabled={disabled}
							onChange={(ev) => setDraft(ev.target.value)}
							onBlur={commit}
							onKeyDown={(ev) => {
								if (ev.key === "Enter") commit();
							}}
						/>
					</label>
					<button
						className="send"
						disabled={disabled}
						onClick={() => {
							onTaken();
							setOpen(false);
						}}
					>
						Jag har tagit en paus
					</button>
				</div>
			)}
		</div>
	);
}
