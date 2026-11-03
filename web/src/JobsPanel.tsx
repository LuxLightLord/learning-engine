import { useEffect, useState } from "react";
import type { JobsOverview, JobsStateMessage } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";

const STATUS_SV: Record<string, string> = {
	queued: "i kö",
	running: "körs",
	done: "klar",
	failed: "fel",
	paused: "pausad",
};

/** Badge text, e.g. "⚙ 1 körs · 12 i kö · 1 fel". */
export function jobsBadge(s: JobsStateMessage): string {
	const parts: string[] = [];
	if (s.running) parts.push(`${s.running} körs`);
	if (s.queued) parts.push(`${s.queued} i kö`);
	if (s.failed) parts.push(`${s.failed} fel`);
	if (parts.length === 0) parts.push("inga jobb");
	if (s.paused && (s.queued || s.running)) parts.push("pausad");
	return `⚙ ${parts.join(" · ")}`;
}

interface Props {
	state: JobsStateMessage;
	/** Changes on every jobs broadcast → refetch. */
	version: number;
	onStart: () => void;
	onPause: () => void;
	onRetry: (id: string) => void;
	onClose: () => void;
}

export function JobsPanel({ state, version, onStart, onPause, onRetry, onClose }: Props) {
	const [data, setData] = useState<JobsOverview | undefined>();
	const [error, setError] = useState<string | undefined>();

	useEffect(() => {
		let cancelled = false;
		fetch("/api/jobs")
			.then(async (r) => {
				const body = await r.json();
				if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
				return body as JobsOverview;
			})
			.then((d) => !cancelled && (setData(d), setError(undefined)))
			.catch((e) => !cancelled && setError((e as Error).message));
		return () => {
			cancelled = true;
		};
	}, [version]);

	const imp = data?.import;
	return (
		<div className="jobs-overlay" onClick={onClose}>
			<aside className="jobs-panel" onClick={(e) => e.stopPropagation()}>
				<div className="jobs-head">
					<strong>Jobb</strong>
					<span className="muted">{state.paused ? "Kön är pausad" : "Kön körs"}</span>
					{state.paused ? (
						<button className="send" onClick={onStart}>
							Start
						</button>
					) : (
						<button onClick={onPause}>Pausa</button>
					)}
					<button onClick={onClose} title="Stäng">
						×
					</button>
				</div>
				{state.current && (
					<div className="jobs-current">
						Körs nu: <strong>{state.current.title}</strong>
					</div>
				)}
				{error && <div className="msg error">{error}</div>}
				{!imp && !error && <div className="muted">Ingen import ännu.</div>}
				{imp && (
					<>
						<div className="jobs-import">
							Import {imp.subject} · {STATUS_SV[imp.status] ?? imp.status} · {new Date(imp.created_at).toLocaleString("sv-SE")}
						</div>
						<ul className="jobs-list">
							{data!.jobs.map((j) => (
								<li key={j.id} className={`job job-${j.status}`}>
									<span className="job-status">{STATUS_SV[j.status] ?? j.status}</span>
									<span className="job-title">{j.title}</span>
									{j.attempts > 1 && <span className="muted"> (försök {j.attempts})</span>}
									{j.status === "failed" && (
										<button onClick={() => onRetry(j.id)} className="retry">
											Försök igen
										</button>
									)}
									{j.error && <div className="job-error">{j.error}</div>}
								</li>
							))}
						</ul>
						{imp.report && (
							<details className="jobs-report" open>
								<summary>Importrapport</summary>
								<Markdown text={imp.report} />
							</details>
						)}
					</>
				)}
			</aside>
		</div>
	);
}
