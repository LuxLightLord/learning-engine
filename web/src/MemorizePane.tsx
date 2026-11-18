import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CardGradingData, ImageAttachment, MemorizeOverview, MemorizeSettings, MemorizeState } from "../../server/src/protocol.ts";
import { CardFilter, CardGroupsPopover } from "./CardFilter.tsx";
import type { RequestPreview } from "./ExerciseCard.tsx";
import { ForecastChart } from "./ForecastChart.tsx";
import { Markdown } from "./Markdown.tsx";
import { type Grade, type Grading, MemorizeCard, type ReviewExtra } from "./MemorizeCard.tsx";
import type { RequestPhoneToken, SubscribePhone } from "./PhotoDrop.tsx";
import type { ChatItem } from "./useEngine.ts";

/**
 * The Memorera card pane (Plans/memorera.md §2.2, §5.2): header (counts, Filter, Nya kort per dag, Schemaläggning
 * SM-2/FSRS (Plans/sm2-switch.md), paused cards, scheduler note), the card, Pausa / Fel i kortet / Grupper (Plans/card-groups.md), the done state and Översikt (forecast, new-card plan, card list).
 * The server picks the next card; the current card id is kept in sessionStorage so a reload keeps it.
 * A hand-in's result comes from this tab's chat (grade_card details); a turn that ends without it = interrupted.
 */

const CURRENT_KEY = "engine.memorize.current";
const HANDIN_KEY = "engine.memorize.handin";
const WIDTH_KEY = "engine.memorizeWidth";
const GRADE_TOOL = "grade_card";
const MIN_W = 360;

const ss = {
	get: (k: string) => {
		try {
			return sessionStorage.getItem(k);
		} catch {
			return null;
		}
	},
	set: (k: string, v: string | null) => {
		try {
			if (v === null) sessionStorage.removeItem(k);
			else sessionStorage.setItem(k, v);
		} catch {
			// ignore
		}
	},
};

/** First prompt of a hand-in; the server builds the same text (ws.ts cardSubmitText). */
export function cardSubmitText(item: string, prompt: string, id: string): string {
	const t = prompt.replace(/\s+/g, " ").trim();
	return `Kort: ${item} – ${t.length > 80 ? `${t.slice(0, 79)}…` : t} [${id}]`;
}

/** The latest grade_card result for this card in the chat. */
function latestGrading(items: ChatItem[], cardId: string): CardGradingData | undefined {
	let found: CardGradingData | undefined;
	for (const it of items) {
		if (it.role !== "assistant") continue;
		for (const p of it.parts) {
			if (p.kind !== "tool" || p.name !== GRADE_TOOL || p.status !== "ok") continue;
			const d = p.details as Partial<CardGradingData> | undefined;
			if (d?.card_id === cardId) found = d as CardGradingData;
		}
	}
	return found;
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
	const r = await fetch(url, init);
	const b = (await r.json().catch(() => ({}))) as T & { error?: string };
	if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
	return b;
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function MemorizePane({
	items,
	running,
	connected,
	onCardSubmit,
	onCardFix,
	requestPreview,
	requestToken,
	subscribePhone,
}: {
	items: ChatItem[];
	running: boolean;
	connected: boolean;
	onCardSubmit: (cardId: string, images: ImageAttachment[], text: string) => void;
	onCardFix: (cardId: string) => void;
	requestPreview: RequestPreview;
	requestToken: RequestPhoneToken;
	subscribePhone: SubscribePhone;
}) {
	const [state, setState] = useState<MemorizeState | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [filterOpen, setFilterOpen] = useState(false);
	const [groupsOpen, setGroupsOpen] = useState(false);
	/** Bumped when the Grupper popover changed memberships or groups: the open filter refetches its counts. */
	const [groupsVersion, setGroupsVersion] = useState(0);
	const [handin, setHandin] = useState<string | null>(() => ss.get(HANDIN_KEY));
	const [overviewOpen, setOverviewOpen] = useState(false);
	const [horizon, setHorizon] = useState(14);
	const [overview, setOverview] = useState<MemorizeOverview | undefined>();
	const [version, setVersion] = useState(0);
	const [width, setWidth] = useState(() => {
		try {
			return Number(localStorage.getItem(WIDTH_KEY)) || Math.round(window.innerWidth * 0.5);
		} catch {
			return Math.round(window.innerWidth * 0.5);
		}
	});
	const dragging = useRef(false);

	const apply = useCallback((s: MemorizeState) => {
		setState(s);
		setError(undefined);
		ss.set(CURRENT_KEY, s.card?.id ?? null);
		setVersion((v) => v + 1);
	}, []);

	const load = useCallback(() => {
		const current = ss.get(CURRENT_KEY);
		api<MemorizeState>(`/api/memorize/state${current ? `?current=${encodeURIComponent(current)}` : ""}`)
			.then(apply)
			.catch((err: Error) => setError(err.message));
	}, [apply]);

	useEffect(() => {
		if (connected) load();
	}, [connected, load]);
	// The other machine may have reviewed: refresh on focus.
	useEffect(() => {
		const f = () => load();
		window.addEventListener("focus", f);
		return () => window.removeEventListener("focus", f);
	}, [load]);
	// A chat turn ended (Fel i kortet edited the card, a grading finished): reload the card.
	const wasRunning = useRef(running);
	useEffect(() => {
		if (wasRunning.current && !running) load();
		wasRunning.current = running;
	}, [running, load]);

	useEffect(() => {
		if (!overviewOpen) return;
		let cancelled = false;
		api<MemorizeOverview>(`/api/memorize/overview?horizon=${horizon}`)
			.then((o) => !cancelled && setOverview(o))
			.catch((err: Error) => !cancelled && setError(err.message));
		return () => {
			cancelled = true;
		};
	}, [overviewOpen, horizon, version]);

	// Resize by dragging the divider.
	useEffect(() => {
		const move = (ev: MouseEvent) => {
			if (dragging.current) setWidth(Math.max(MIN_W, Math.min(ev.clientX, window.innerWidth - 360)));
		};
		const up = () => {
			if (!dragging.current) return;
			dragging.current = false;
			document.body.classList.remove("resizing");
			setWidth((w) => {
				try {
					localStorage.setItem(WIDTH_KEY, String(w));
				} catch {
					// ignore
				}
				return w;
			});
		};
		window.addEventListener("mousemove", move);
		window.addEventListener("mouseup", up);
		return () => {
			window.removeEventListener("mousemove", move);
			window.removeEventListener("mouseup", up);
		};
	}, []);

	const card = state?.card ?? null;
	const grading: Grading = useMemo(() => {
		if (!card || handin !== card.id) return { status: "none" };
		const g = latestGrading(items, card.id);
		if (g) return { status: "done", proposal: g.proposed_rating, verdict: g.verdict, points: g.points, max_points: g.max_points, graded_id: g.graded_id };
		return running ? { status: "grading" } : { status: "aborted" };
	}, [card, handin, items, running]);

	const setHandinFor = (id: string | null) => {
		ss.set(HANDIN_KEY, id);
		setHandin(id);
	};

	const grade = async (rating: Grade, extra: ReviewExtra) => {
		if (!card || busy) return;
		setBusy(true);
		try {
			const s = await api<MemorizeState>("/api/memorize/review", json("POST", { card_id: card.id, rating, ...extra }));
			setHandinFor(null);
			ss.set(CURRENT_KEY, null);
			// The server picked the next card (current dropped).
			apply(s);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const submit = (images: ImageAttachment[]) => {
		if (!card) return;
		if (running && !window.confirm("En tur pågår i chatten. Avbryta den och lämna in kortet i en ny chatt?")) return;
		setHandinFor(card.id);
		onCardSubmit(card.id, images, cardSubmitText(card.item, card.prompt, card.id));
	};

	const fix = () => {
		if (!card) return;
		if (running && !window.confirm("En tur pågår i chatten. Avbryta den och starta en ny chatt om kortet?")) return;
		onCardFix(card.id);
	};

	const pause = async () => {
		if (!card) return;
		try {
			ss.set(CURRENT_KEY, null);
			apply(await api<MemorizeState>("/api/memorize/pause", json("POST", { card_id: card.id })));
		} catch (err) {
			setError((err as Error).message);
		}
	};

	const unpause = async () => {
		try {
			apply(await api<MemorizeState>("/api/memorize/pause", json("POST", { all: false })));
		} catch (err) {
			setError((err as Error).message);
		}
	};

	const putSettings = async (patch: Partial<MemorizeSettings>) => {
		try {
			ss.set(CURRENT_KEY, null);
			apply(await api<MemorizeState>("/api/memorize/settings", json("PUT", patch)));
		} catch (err) {
			setError((err as Error).message);
		}
	};

	/** The Grupper popover: replace the current card's groups; the card stays (current = its id). */
	const setCardGroups = async (groupIds: string[]) => {
		if (!card) return;
		apply(await api<MemorizeState>("/api/memorize/card-groups", json("PUT", { card_id: card.id, group_ids: groupIds })));
		setGroupsVersion((v) => v + 1);
	};
	const closeGroups = useCallback(() => setGroupsOpen(false), []);
	useEffect(() => setGroupsOpen(false), [card?.id]);

	const [perDay, setPerDay] = useState<string>("");
	useEffect(() => {
		if (state) setPerDay(String(state.settings.new_per_day));
	}, [state?.settings.new_per_day]);
	const savePerDay = () => {
		const n = Number(perDay);
		if (!state || !Number.isInteger(n) || n < 0 || n === state.settings.new_per_day) return setPerDay(String(state?.settings.new_per_day ?? ""));
		void putSettings({ new_per_day: n });
	};

	const c = state?.counts;
	return (
		<>
			<div className="graph-pane memorize-pane" style={{ width }}>
				<div className="graph-head memorize-head">
					<strong>Memorera</strong>
					{c && (
						<span className="small">
							Att repetera nu: <strong>{c.due}</strong> · Nya kvar idag: <strong>{c.new_left}</strong> · Inlärda: {c.learned}/{c.total}
						</span>
					)}
					<button disabled={!state} onClick={() => setFilterOpen((o) => !o)}>
						Filter
					</button>
				</div>
				{state && (
					<div className="memorize-settings small">
						<label title="Nya kort per dag (alla kurser)">
							Nya kort per dag{" "}
							<input
								type="number"
								min={0}
								value={perDay}
								onChange={(ev) => setPerDay(ev.target.value)}
								onBlur={savePerDay}
								onKeyDown={(ev) => ev.key === "Enter" && savePerDay()}
							/>
						</label>
						<label title="Vilken schemaläggning som styr kön (båda uppdateras vid varje repetition)">
							Schemaläggning{" "}
							<select value={state.settings.scheduler} onChange={(ev) => void putSettings({ scheduler: ev.target.value as MemorizeSettings["scheduler"] })}>
								<option value="sm2">SM-2 (Lin_Alg)</option>
								<option value="fsrs">FSRS</option>
							</select>
						</label>
						{state.counts.paused_all > 0 && <button onClick={() => void unpause()}>Ta tillbaka pausade kort ({state.counts.paused_all})</button>}
						<span className="muted" title={state.settings.scheduler === "fsrs" ? "FSRS-7; anpassas automatiskt från 1000 repetitioner" : undefined}>
							{state.fsrs_note}
						</span>
						{state.fsrs_error && <span className="preview-error" title={state.fsrs_error}>⚠ Anpassning misslyckades</span>}
					</div>
				)}
				{error && <div className="graph-error">⚠ {error}</div>}
				<div className="memorize-body">
					{filterOpen && state && (
						<CardFilter
							settings={state.settings}
							onChange={putSettings}
							onState={apply}
							onClose={() => setFilterOpen(false)}
							refreshKey={groupsVersion}
							current={card?.id ?? null}
						/>
					)}
					{!state ? (
						<div className="muted">…</div>
					) : card ? (
						<>
							<MemorizeCard
								key={card.id}
								card={card}
								grading={grading}
								busy={busy}
								onGrade={(r, x) => void grade(r, x)}
								onSubmit={submit}
								requestPreview={requestPreview}
								requestToken={requestToken}
								subscribePhone={subscribePhone}
							/>
							<div className="memorize-under">
								<button onClick={() => void pause()} disabled={grading.status === "grading"} title="Kortet visas inte igen idag. Schemat ändras inte.">
									Pausa kortet till imorgon
								</button>
								<button onClick={fix} disabled={!connected} title="Starta en CardMaker-chatt om kortet">
									Fel i kortet
								</button>
								<span className="group-anchor">
									<button onClick={() => setGroupsOpen((o) => !o)} title="Lägg kortet i grupper (Filter → Grupper)">
										Grupper ({card.groups.length})
									</button>
									{groupsOpen && <CardGroupsPopover cardId={card.id} groups={card.groups} onSet={setCardGroups} onClose={closeGroups} />}
								</span>
							</div>
						</>
					) : (
						<div className="memorize-done">
							<div className="report-title">Klart för nu! 🎉</div>
							{state.done?.next_in && (
								<div>
									Nästa kort kommer om <strong>{state.done.next_in}</strong>.
								</div>
							)}
							{!!state.done?.locked && <div>{state.done.locked} kort väntar på att du först lär dig formuleringen eller stegen i beviset.</div>}
							{state.done?.raise_limit && (
								<div>
									Höj <em>Nya kort per dag</em> om du vill lära dig fler kort idag.
								</div>
							)}
							{!!state.done?.paused && <div>{state.done.paused} kort är pausade till imorgon.</div>}
							{state.counts.total === 0 && <div className="muted">Inga kort i filtret. Skapa kort i chatten (t.ex. "Skapa kort för TMA976") eller ändra filtret.</div>}
						</div>
					)}

					<details className="memorize-overview" open={overviewOpen} onToggle={(ev) => setOverviewOpen((ev.target as HTMLDetailsElement).open)}>
						<summary>Översikt</summary>
						<div className="horizon">
							{[7, 14, 30].map((h) => (
								<button key={h} className={h === horizon ? "send" : ""} onClick={() => setHorizon(h)}>
									{h} dagar
								</button>
							))}
						</div>
						{overview && overview.horizon === horizon ? (
							<>
								<ForecastChart data={overview} />
								<div className="muted small">
									Bara repetitioner som redan är schemalagda i filtret: nya kort du lär dig framöver tillkommer. Kort som sitter bra får hamna efter tentan
									(schemaläggningen känner inte till tentadatumet).
									{overview.later > 0 && ` Ytterligare ${overview.later} kort repeteras senare än så.`}
								</div>
								{overview.plan.length > 0 && (
									<div className="memorize-plan">
										<strong>Nya kort</strong> <span className="muted small">(uppskattning med {overview.per_day} per dag)</span>
										<ul>
											{overview.plan.map((p) => (
												<li key={p.course}>
													{p.ok ? "" : "⚠️ "}
													<strong>{p.course}</strong>: {p.fresh} nya kvar,{" "}
													{p.never ? "introduceras inte med 0 nya kort per dag" : `alla introducerade ${p.done_day}`}
													{p.exam ? ` (tentan ${p.exam})` : ""}
												</li>
											))}
										</ul>
									</div>
								)}
								<ul className="memorize-list">
									{overview.list.map((x) => (
										<li key={x.id}>
											<span className="muted small">
												{x.topic} · {x.item} · {x.kind}
											</span>
											<Markdown text={x.prompt} />
											<span className="muted small">{x.status}</span>
										</li>
									))}
								</ul>
							</>
						) : (
							<div className="muted">…</div>
						)}
					</details>
				</div>
			</div>
			<div
				className="divider"
				onMouseDown={(ev) => {
					ev.preventDefault();
					dragging.current = true;
					document.body.classList.add("resizing");
				}}
			/>
		</>
	);
}
