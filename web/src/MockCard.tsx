import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ImageAttachment, MockCardData, MockState } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { PhotoDrop, QrButton, type RequestPhoneToken, type SubscribePhone } from "./PhotoDrop.tsx";
import { ProblemView } from "./WrittenCard.tsx";

/** The chat is idle (connected, no turn running): Lämna in is only possible then. */
export const IdleContext = createContext(true);

const POLL_MS = 20_000;

/** "1:05:09" / "45:09" */
function clock(s: number): string {
	const a = Math.max(0, Math.floor(s));
	const h = Math.floor(a / 3600);
	const m = Math.floor((a % 3600) / 60);
	const sec = a % 60;
	const mm = h ? String(m).padStart(2, "0") : String(m);
	return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

/** The text of the "Provtenta inlämnad" prompt (the server composes the same). */
export function submitText(numbers: number[], photos: Map<number, ImageAttachment[]>): string {
	const lines = ["Provtenta inlämnad", ""];
	let k = 0;
	for (const n of numbers) {
		const c = photos.get(n)?.length ?? 0;
		if (c === 0) lines.push(`Uppgift ${n}: inget inlämnat`);
		else {
			lines.push(`Uppgift ${n}: bild ${k + 1}${c > 1 ? `–${k + c}` : ""}`);
			k += c;
		}
	}
	return lines.join("\n");
}

/**
 * Mock exam card (show_mock, Archive/grader.md §2.2): exam label, aids, a timer (Start / Paus, red overtime)
 * persisted on the server, the problems (hidden while the timer isn't running), Avsluta skrivningen →
 * a photo area per problem + one QR whose phone page picks the problem → Lämna in.
 */
export function MockCard({
	data,
	onSubmit,
	requestToken,
	subscribePhone,
}: {
	data: MockCardData;
	onSubmit: (runId: string, problems: { number: number; images: ImageAttachment[] }[], text: string) => void;
	requestToken: RequestPhoneToken;
	subscribePhone: SubscribePhone;
}) {
	const idle = useContext(IdleContext);
	const [state, setState] = useState<MockState | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [offset, setOffset] = useState(0);
	const [, setTick] = useState(0);
	const [photos, setPhotos] = useState<Map<number, ImageAttachment[]>>(() => new Map());
	const [submittedHere, setSubmittedHere] = useState(false);
	const numbers = data.problems.map((p) => p.number ?? 0);

	const apply = useCallback((s: MockState) => {
		setState(s);
		setOffset(new Date(s.now).getTime() - Date.now());
		setError(undefined);
	}, []);

	const load = useCallback(async () => {
		try {
			const r = await fetch(`/api/mock/${data.run_id}`);
			const b = (await r.json()) as MockState & { error?: string };
			if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
			apply(b);
		} catch (err) {
			setError((err as Error).message);
		}
	}, [data.run_id, apply]);

	useEffect(() => {
		void load();
		const t = window.setInterval(() => void load(), POLL_MS);
		const onFocus = () => void load();
		window.addEventListener("focus", onFocus);
		return () => {
			window.clearInterval(t);
			window.removeEventListener("focus", onFocus);
		};
	}, [load]);

	const running = !!state?.timer_started_at;
	useEffect(() => {
		if (!running) return;
		const t = window.setInterval(() => setTick((x) => x + 1), 1000);
		return () => window.clearInterval(t);
	}, [running]);

	const timer = async (action: "start" | "pause" | "end") => {
		try {
			const r = await fetch(`/api/mock/${data.run_id}/timer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
			const b = (await r.json()) as MockState & { error?: string };
			if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
			apply(b);
		} catch (err) {
			setError((err as Error).message);
		}
	};

	// Phone photos (one QR for the mock; the phone page picks the problem).
	const upload = state?.status === "writing" ? !!state.writing_ended_at : state?.status === "submitted" && !submittedHere;
	useEffect(() => {
		if (!upload) return;
		return subscribePhone((u) => {
			if (u.target.kind !== "mock" || u.target.run_id !== data.run_id || u.problem === undefined) return;
			const n = u.problem;
			setPhotos((cur) => new Map(cur).set(n, [...(cur.get(n) ?? []), ...u.images]));
		});
	}, [upload, subscribePhone, data.run_id]);

	const elapsed = state
		? state.elapsed_s + (state.timer_started_at ? Math.max(0, (Date.now() + offset - new Date(state.timer_started_at).getTime()) / 1000) : 0)
		: 0;
	const remaining = (state?.duration_s ?? 0) - elapsed;

	const submit = () => {
		if (!idle) return;
		const empty = numbers.filter((n) => !(photos.get(n)?.length));
		if (empty.length && !window.confirm(`Inga bilder för uppgift ${empty.join(", ")} (räknas som inget inlämnat). Lämna in ändå?`)) return;
		const problems = numbers.map((n) => ({ number: n, images: photos.get(n) ?? [] }));
		setSubmittedHere(true);
		onSubmit(data.run_id, problems, submitText(numbers, photos));
	};
	const endWriting = () => {
		if (window.confirm("Avsluta skrivningen? Timern stoppas och du laddar upp dina lösningar.")) void timer("end");
	};

	let phase: "loading" | "writing" | "upload" | "submitted" | "finished" = "loading";
	if (state) {
		if (state.status === "finished") phase = "finished";
		else if (state.status === "submitted") phase = submittedHere ? "submitted" : "upload";
		else if (state.writing_ended_at) phase = "upload";
		else phase = "writing";
	}
	if (submittedHere && phase === "upload") phase = "submitted";
	const showProblems = phase === "upload" || (phase === "writing" && running);

	return (
		<div className="mcq mock-card">
			<div className="exercise-label muted small">Provtenta · {data.subject}</div>
			<div className="mock-head">
				<strong>{data.exam_label}</strong>
				<span className="muted small">
					{" "}
					· {data.problems.length} uppgift{data.problems.length > 1 ? "er" : ""} · {String(data.problems.reduce((s, p) => s + p.points, 0)).replace(".", ",")} p
				</span>
			</div>
			{data.aids && (
				<div className="muted small">
					Hjälpmedel: <Markdown text={data.aids} />
				</div>
			)}
			{state && (
				<div className="mock-timer">
					<span className={`mock-clock ${remaining < 0 ? "overtime" : ""}`}>{remaining >= 0 ? clock(remaining) : `+${clock(-remaining)}`}</span>
					<span className="muted small">
						{" "}
						{remaining >= 0 ? "kvar" : "över tiden"} · {clock(elapsed)} av {clock(state.duration_s)}
					</span>
					{phase === "writing" && (
						<>
							{running ? (
								<button onClick={() => void timer("pause")}>Paus</button>
							) : (
								<button className="send" onClick={() => void timer("start")}>
									{elapsed > 0 ? "Fortsätt" : "Start"}
								</button>
							)}
							<button onClick={endWriting} disabled={elapsed === 0 && !running}>
								Avsluta skrivningen
							</button>
						</>
					)}
				</div>
			)}
			{error && <div className="preview-error small">{error}</div>}
			{phase === "writing" && !running && <div className="muted mock-hidden">Uppgifterna visas när timern går.</div>}
			{showProblems &&
				data.problems.map((p) => (
					<section key={p.number} className="written-section">
						<ProblemView p={p} />
						{phase === "upload" && (
							<PhotoDrop
								images={photos.get(p.number ?? 0) ?? []}
								onChange={(fn) => setPhotos((cur) => new Map(cur).set(p.number ?? 0, fn(cur.get(p.number ?? 0) ?? [])))}
							/>
						)}
					</section>
				))}
			{phase === "upload" && (
				<div className="mcq-actions">
					{state?.status === "submitted" && <span className="muted small">Inlämningen avbröts: ladda upp igen och lämna in.</span>}
					<QrButton target={{ kind: "mock", run_id: data.run_id }} requestToken={requestToken} title="Ladda upp från mobilen (välj uppgift på mobilen)" />
					<button className="send" disabled={!idle} onClick={submit}>
						Lämna in
					</button>
				</div>
			)}
			{phase === "submitted" && <div className="mcq-meta muted">Inlämnad · rättas…</div>}
			{phase === "finished" && <div className="mcq-meta muted">Rättad</div>}
		</div>
	);
}
