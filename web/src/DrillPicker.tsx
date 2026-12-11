import { useState } from "react";
import type { CourseGraphNode, DrillDifficulty, LevelValue } from "../../server/src/protocol.ts";
import { LEVEL_NAMES } from "./CourseGraph.tsx";

/** Drill mode (Plans/drill-mode.md): difficulty selector, level dots, the drill panel's item picker. */

export const DIFFICULTIES: DrillDifficulty[] = ["easy", "medium", "hard", "exam"];
export const DIFFICULTY_SV: Record<DrillDifficulty, string> = { easy: "Lätt", medium: "Medium", hard: "Svår", exam: "Tenta" };
const DIFFICULTY_KEY = "engine.drillDifficulty";

/** The level chip on drill cards (Plans/drill-difficulty-chip.md). */
export function DifficultyChip({ difficulty }: { difficulty: DrillDifficulty }) {
	return (
		<span className={`difficulty-chip difficulty-${difficulty}`} title="Nivå">
			{DIFFICULTY_SV[difficulty]}
		</span>
	);
}

/** The last used drill level (Medium the first time). */
export function storedDifficulty(): DrillDifficulty {
	try {
		const v = localStorage.getItem(DIFFICULTY_KEY);
		return v && (DIFFICULTIES as string[]).includes(v) ? (v as DrillDifficulty) : "medium";
	} catch {
		return "medium";
	}
}

export function storeDifficulty(d: DrillDifficulty): void {
	try {
		localStorage.setItem(DIFFICULTY_KEY, d);
	} catch {
		// ignore
	}
}

/** Swedish level name → key ("Nästa uppgift · nivå: Svår"). */
export function difficultyFromSv(sv: string): DrillDifficulty | undefined {
	return DIFFICULTIES.find((d) => DIFFICULTY_SV[d].toLowerCase() === sv.trim().toLowerCase());
}

/** Segmented selector Lätt / Medium / Svår / Tenta; a choice is remembered as the last used level. */
export function DifficultySelect({ value, onChange, disabled }: { value: DrillDifficulty; onChange: (d: DrillDifficulty) => void; disabled?: boolean }) {
	return (
		<div className="segmented" role="radiogroup" aria-label="Nivå">
			{DIFFICULTIES.map((d) => (
				<button
					key={d}
					role="radio"
					aria-checked={value === d}
					className={value === d ? "on" : ""}
					disabled={disabled}
					onClick={() => {
						storeDifficulty(d);
						onChange(d);
					}}
				>
					{DIFFICULTY_SV[d]}
				</button>
			))}
		</div>
	);
}

const LEVEL_VALUE_SV: Record<LevelValue, string> = { yes: "ja (testad)", inferred: "härledd", no: "nej", untested: "ej testad" };

/** Three level dots (filled = tested, ring = inferred, red = not reached). */
export function LevelDots({ levels }: { levels: LevelValue[] }) {
	return (
		<span className="level-dots">
			{levels.map((l, i) => (
				<span key={i} className={`dot dot-${l}`} title={`${LEVEL_NAMES[i]}: ${LEVEL_VALUE_SV[l]}`} />
			))}
		</span>
	);
}

interface PanelProps {
	subject: string;
	nodes: CourseGraphNode[];
	busy: boolean;
	onStart: (items: string[], difficulty: DrillDifficulty) => void;
	onClose: () => void;
}

/** Drill panel (graph pane header "Drilla"): all the course's items by topic, start layer first. */
export function DrillPanel({ subject, nodes, busy, onStart, onClose }: PanelProps) {
	const [checked, setChecked] = useState<Set<string>>(() => new Set());
	const [difficulty, setDifficulty] = useState<DrillDifficulty>(storedDifficulty);
	const ordered = [...nodes.filter((n) => n.layer === "start"), ...nodes.filter((n) => n.layer !== "start")];
	const toggle = (ids: string[], on: boolean) =>
		setChecked((cur) => {
			const next = new Set(cur);
			for (const id of ids) {
				if (on) next.add(id);
				else next.delete(id);
			}
			return next;
		});
	// Graph order: the picked items in the order they are listed.
	const picked = ordered.flatMap((n) => n.items.map((i) => i.id)).filter((id) => checked.has(id));
	return (
		<aside className="node-panel drill-panel">
			<div className="node-panel-head">
				<strong>Drilla · {subject}</strong>
				<button className="icon" onClick={onClose} title="Stäng">
					×
				</button>
			</div>
			<div className="drill-controls">
				<DifficultySelect value={difficulty} onChange={setDifficulty} />
				<button className="send" disabled={busy || picked.length === 0} onClick={() => onStart(picked, difficulty)}>
					Starta drill
				</button>
			</div>
			{ordered.map((n) => {
				const ids = n.items.map((i) => i.id);
				const all = ids.length > 0 && ids.every((id) => checked.has(id));
				return (
					<section key={n.id} className="drill-topic">
						<div className="drill-topic-head">
							<strong>{n.name}</strong>
							{n.layer === "start" && <span className="muted small"> · förkunskap</span>}
							<label className="muted small drill-all">
								<input type="checkbox" checked={all} onChange={(ev) => toggle(ids, ev.target.checked)} /> markera alla
							</label>
						</div>
						<ul className="node-items">
							{n.items.map((it) => (
								<li key={it.id}>
									<label className="drill-item">
										<input type="checkbox" checked={checked.has(it.id)} onChange={(ev) => toggle([it.id], ev.target.checked)} />
										<LevelDots levels={it.levels} />
										<span>{it.name}</span>
									</label>
								</li>
							))}
						</ul>
					</section>
				);
			})}
		</aside>
	);
}
