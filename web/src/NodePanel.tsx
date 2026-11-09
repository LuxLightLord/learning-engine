import type { CourseGraphNode, LevelValue, SessionSeed } from "../../server/src/protocol.ts";
import { fmtPoints, fmtWeeks, LEVEL_NAMES, MasteryBar, STATUS_SV } from "./CourseGraph.tsx";
import { Markdown } from "./Markdown.tsx";

const LEVEL_VALUE_SV: Record<LevelValue, string> = { yes: "ja (testad)", inferred: "härledd", no: "nej", untested: "ej testad" };
const KIND_SV: Record<string, string> = { definition: "definition", theorem: "sats", method: "metod" };

/**
 * Starta: resume an active teaching run; otherwise calibrate when there is no finished calibration
 * (this also resumes an unfinished one), else teach (D40).
 */
export function startKind(n: CourseGraphNode): SessionSeed["kind"] {
	if (n.teaching?.status === "active") return "teach";
	return n.calibration ? "teach" : "calibrate";
}

interface Props {
	node: CourseGraphNode;
	subject: string;
	vault: string;
	busy: boolean;
	onStart: (kind: SessionSeed["kind"]) => void;
	onUndone: () => void;
	onClose: () => void;
}

export function NodePanel({ node: n, subject, vault, busy, onStart, onUndone, onClose }: Props) {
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
						<span className="level-dots">
							{it.levels.map((l, i) => (
								<span key={i} className={`dot dot-${l}`} title={`${LEVEL_NAMES[i]}: ${LEVEL_VALUE_SV[l]}`} />
							))}
						</span>
						<span>
							{it.name} <span className="muted small">· {KIND_SV[it.kind] ?? it.kind}</span>
						</span>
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
