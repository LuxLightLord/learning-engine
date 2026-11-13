import { useEffect, useState } from "react";
import type { CourseGraphNode, DrillDifficulty } from "../../server/src/protocol.ts";
import { fmtPoints, fmtWeeks, MasteryBar, STATUS_SV } from "./CourseGraph.tsx";
import { DifficultySelect, LevelDots, storedDifficulty } from "./DrillPicker.tsx";
import { Markdown } from "./Markdown.tsx";

/** Kinds of a calibrate/teach start. */
export type TopicSeedKind = "calibrate" | "teach";
const KIND_SV: Record<string, string> = { definition: "definition", theorem: "sats", method: "metod" };

/**
 * Starta: resume an active teaching run; otherwise calibrate when there is no finished calibration
 * (this also resumes an unfinished one), else teach (D40).
 */
export function startKind(n: CourseGraphNode): TopicSeedKind {
	if (n.teaching?.status === "active") return "teach";
	return n.calibration ? "teach" : "calibrate";
}

interface Props {
	node: CourseGraphNode;
	subject: string;
	vault: string;
	busy: boolean;
	onStart: (kind: TopicSeedKind) => void;
	/** Drilla: the checked items (item ids) at a level. */
	onDrill: (items: string[], difficulty: DrillDifficulty) => void;
	onUndone: () => void;
	onClose: () => void;
}

export function NodePanel({ node: n, subject, vault, busy, onStart, onDrill, onUndone, onClose }: Props) {
	// No item is checked when the panel opens or the node changes.
	const [checked, setChecked] = useState<Set<string>>(() => new Set());
	const [difficulty, setDifficulty] = useState<DrillDifficulty>(storedDifficulty);
	useEffect(() => setChecked(new Set()), [n.id]);
	const toggle = (id: string, on: boolean) =>
		setChecked((cur) => {
			const next = new Set(cur);
			if (on) next.add(id);
			else next.delete(id);
			return next;
		});
	const picked = n.items.map((i) => i.id).filter((id) => checked.has(id));
	const obsidian = n.notePath ? `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(n.notePath.replace(/\.md$/, ""))}` : undefined;
	const kind = startKind(n);
	const meta = [fmtWeeks(n.weeks), n.parts ? `${fmtPoints(n.points)} (${n.parts} deluppg.)` : "", n.openDifficulties ? `⚠ ${n.openDifficulties} svårigheter` : ""].filter(Boolean);
	return (
		<aside className="node-panel">
			<div className="node-panel-head">
				<strong>{n.name}</strong>
				<button className="icon" onClick={onClose} title="Stäng">
					×
				</button>
			</div>
			<div className="muted">
				{n.layer === "start" ? `Förkunskap till ${subject} · ` : ""}
				{STATUS_SV[n.status]}
				{n.available ? " · tillgänglig" : ""}
			</div>
			<MasteryBar mastery={n.mastery} />
			{meta.length > 0 && <div className="muted small">{meta.join(" · ")}</div>}

			<div className="node-actions">
				<button className="send" disabled={busy} onClick={() => onStart(kind)} title={kind === "calibrate" ? "Kalibrera först (Quizzer)" : "Undervisa (Teacher)"}>
					Starta
				</button>
				<button disabled={busy} onClick={() => onStart("calibrate")}>
					Kalibrera om
				</button>
				<button disabled={busy} onClick={() => onStart("teach")}>
					Undervisa
				</button>
				{n.done && (
					<button disabled={busy} onClick={onUndone}>
						Markera ej klar
					</button>
				)}
				{obsidian && (
					<a className="button-link" href={obsidian}>
						Öppna i Obsidian
					</a>
				)}
			</div>

			<h4>Moment ({n.items.length})</h4>
			<ul className="node-items">
				{n.items.map((it) => (
					<li key={it.id}>
						<label className="drill-item">
							<input type="checkbox" checked={checked.has(it.id)} onChange={(ev) => toggle(it.id, ev.target.checked)} />
							<LevelDots levels={it.levels} />
							<span>
								{it.name} <span className="muted small">· {KIND_SV[it.kind] ?? it.kind}</span>
							</span>
						</label>
						{it.difficulties.length > 0 && (
							<ul className="node-diffs">
								{it.difficulties.map((d) => (
									<li key={d.id}>
										⚠ {d.text} <span className="muted small">({d.date})</span>
									</li>
								))}
							</ul>
						)}
					</li>
				))}
			</ul>
			<div className="drill-controls">
				<DifficultySelect value={difficulty} onChange={setDifficulty} />
				<button className="send" disabled={busy || picked.length === 0} onClick={() => onDrill(picked, difficulty)}>
					Drilla
				</button>
			</div>

			<details className="node-summary">
				<summary>
					Kalibrering:{" "}
					{n.calibration ? n.calibration.date : n.calibrationActive ? "pågår" : "ingen"}
					{n.calibration && n.calibrationActive ? " (en ny pågår)" : ""}
				</summary>
				{n.calibration?.summary ? <Markdown text={n.calibration.summary} /> : <div className="muted">–</div>}
			</details>
			<details className="node-summary">
				<summary>
					Undervisning:{" "}
					{n.teaching
						? n.teaching.status === "active"
							? `pågår (${n.teaching.planDone}/${n.teaching.planTotal} moment)`
							: `${n.teaching.outcome === "done" ? "klar" : "pausad"} ${n.teaching.date}`
						: "ingen"}
				</summary>
				{n.teaching?.summary ? <Markdown text={n.teaching.summary} /> : <div className="muted">–</div>}
			</details>
		</aside>
	);
}
