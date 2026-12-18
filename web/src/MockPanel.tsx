import { useEffect, useState } from "react";
import type { MockPanelData } from "../../server/src/protocol.ts";
import { fmtDuration } from "./GradingResult.tsx";

/**
 * Provtenta panel (graph pane header, Archive/grader.md §2.2): the course's reserved exams with their problems
 * (points, tagged items, "ingår ej?", earlier mock results), whole exam or a subset, the scaled time, and the
 * unfinished (Fortsätt) and finished mocks.
 */

const pts = (n: number) => String(Math.round(n * 100) / 100).replace(".", ",");
const day = (ts: string) => new Date(ts).toLocaleDateString("sv-SE");
const STATUS_SV = { active: "ej startad", writing: "skrivning pågår", submitted: "inlämnad, ej rättad", finished: "rättad" } as const;

export function MockPanel({
	subject,
	busy,
	onStart,
	onClose,
}: {
	subject: string;
	busy: boolean;
	/** Start / continue a mock chat. */
	onStart: (runId: string) => void;
	onClose: () => void;
}) {
	const [data, setData] = useState<MockPanelData | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [exam, setExam] = useState<string | undefined>();
	const [checked, setChecked] = useState<Set<number>>(() => new Set());
	const [lengthMin, setLengthMin] = useState("");
	const [starting, setStarting] = useState(false);

	useEffect(() => {
		let cancelled = false;
		fetch(`/api/mock?subject=${encodeURIComponent(subject)}`)
			.then(async (r) => {
				const b = (await r.json()) as MockPanelData & { error?: string };
				if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
				if (!cancelled) setData(b);
			})
			.catch((err: Error) => !cancelled && setError(err.message));
		return () => {
			cancelled = true;
		};
	}, [subject]);

	/** Pick an exam: all its problems except "ingår ej?" are checked by default. */
	const pickExam = (id: string) => {
		const e = data?.exams.find((x) => x.id === id);
		setExam(id);
		setChecked(new Set(e?.problems.filter((p) => !p.outside).map((p) => p.number) ?? []));
	};
	const toggle = (n: number, on: boolean) =>
		setChecked((cur) => {
			const next = new Set(cur);
			if (on) next.add(n);
			else next.delete(n);
			return next;
		});

	const sel = data?.exams.find((x) => x.id === exam);
	const chosenPoints = sel ? sel.problems.filter((p) => checked.has(p.number)).reduce((s, p) => s + p.points, 0) : 0;
	const lengthS = data?.exam_length_s ?? (Number(lengthMin) > 0 ? Number(lengthMin) * 60 : null);
	const share = sel && sel.total_points > 0 ? Math.min(1, chosenPoints / sel.total_points) : 0;
	const durationS = lengthS ? Math.max(60, Math.round((lengthS * share) / 60) * 60) : null;
	const whole = !!sel && sel.problems.every((p) => checked.has(p.number));

	const start = async () => {
		if (!sel || !lengthS || checked.size === 0) return;
		setStarting(true);
		try {
			const r = await fetch("/api/mock", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ subject, exam_id: sel.id, problem_numbers: whole ? null : [...checked].sort((a, b) => a - b), exam_length_s: lengthS }),
			});
			const b = (await r.json()) as { id?: string; error?: string };
			if (!r.ok || !b.id) throw new Error(b.error ?? `HTTP ${r.status}`);
			onStart(b.id);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setStarting(false);
		}
	};

	const unfinished = data?.mocks.filter((m) => m.status !== "finished") ?? [];
	const finished = data?.mocks.filter((m) => m.status === "finished") ?? [];

	return (
		<aside className="node-panel mock-panel">
			<div className="node-panel-head">
				<strong>Provtenta · {subject}</strong>
				<button className="icon" onClick={onClose} title="Stäng">
					×
				</button>
			</div>
			{error && <div className="graph-error">⚠ {error}</div>}
			{!data && !error && <div className="muted">…</div>}
			{data && unfinished.length > 0 && (
				<>
					<h4>Pågående</h4>
					<ul className="node-items">
						{unfinished.map((m) => (
							<li key={m.id} className="mock-row">
								<span>
									{m.exam_label}
									{m.problem_numbers ? ` · uppg. ${m.problem_numbers.join(", ")}` : " · hela"} <span className="muted small">· {STATUS_SV[m.status]} · {day(m.started_at)}</span>
								</span>
								<button disabled={busy} onClick={() => onStart(m.id)}>
									Fortsätt
								</button>
							</li>
						))}
					</ul>
				</>
			)}
			{data && (
				<>
					<h4>Reserverade tentor</h4>
					{data.exams.length === 0 && <div className="muted">Kursen har inga reserverade tentor.</div>}
					{data.exams.map((e) => (
						<section key={e.id} className={`mock-exam ${exam === e.id ? "selected" : ""}`}>
							<label className="drill-topic-head mock-exam-head">
								<input type="radio" name="mock-exam" checked={exam === e.id} onChange={() => pickExam(e.id)} />
								<strong>{e.label}</strong>
								<span className="muted small">· {pts(e.total_points)} p</span>
								{exam === e.id && (
									<label className="muted small drill-all">
										<input
											type="checkbox"
											checked={whole}
											onChange={(ev) => setChecked(new Set(ev.target.checked ? e.problems.map((p) => p.number) : []))}
										/>{" "}
										Hela tentan
									</label>
								)}
							</label>
							{exam === e.id && (
								<ul className="node-items">
									{e.problems.map((p) => (
										<li key={p.number}>
											<label className="drill-item">
												<input type="checkbox" checked={checked.has(p.number)} onChange={(ev) => toggle(p.number, ev.target.checked)} />
												<span>
													Uppgift {p.number} · {pts(p.points)} p
													{p.outside && <span className="mock-outside"> · ingår ej?</span>}
													{p.done.length > 0 && (
														<span className="mock-done">
															{" "}
															· gjord {p.done.map((d) => `${day(d.date)} (${pts(d.points)}/${pts(d.max_points)} p)`).join(", ")}
														</span>
													)}
													<br />
													<span className="muted small">{p.items.join(", ") || "inga taggade items"}</span>
												</span>
											</label>
										</li>
									))}
								</ul>
							)}
						</section>
					))}
					{sel && (
						<div className="drill-controls mock-controls">
							{data.exam_length_s === null && (
								<label className="small">
									Skrivtid (min){" "}
									<input className="mock-length" type="number" min={1} value={lengthMin} onChange={(ev) => setLengthMin(ev.target.value)} />
								</label>
							)}
							<span className="muted small">
								{pts(chosenPoints)} av {pts(sel.total_points)} p · tid {durationS ? fmtDuration(durationS) : "?"}
							</span>
							<button className="send" disabled={busy || starting || checked.size === 0 || !durationS} onClick={() => void start()}>
								Starta
							</button>
						</div>
					)}
				</>
			)}
			{data && finished.length > 0 && (
				<>
					<h4>Gjorda provtentor</h4>
					<ul className="node-items">
						{finished.map((m) => (
							<li key={m.id} className="mock-row">
								<span>
									{m.exam_label}
									{m.problem_numbers ? ` · uppg. ${m.problem_numbers.join(", ")}` : " · hela"}
									<span className="muted small">
										{" "}
										· {day(m.finished_at ?? m.started_at)} · {pts(m.score ?? 0)}/{pts(m.max_points ?? 0)} p{m.grade_estimate ? ` · betyg ${m.grade_estimate}` : ""}
									</span>
								</span>
							</li>
						))}
					</ul>
				</>
			)}
		</aside>
	);
}
