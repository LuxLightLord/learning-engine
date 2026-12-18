/**
 * Memorera scheduler (Archive/memorera.md §3, Archive/sm2-switch.md): two schedulers run in parallel on every
 * review, SM-2 (sm2.ts, a port of Lin_Alg) and ts-fsrs (FSRS-7); the global setting `scheduler` (default
 * SM-2) picks the one that drives the queue (`sched(card, algo)`: due dates, learned/unlocked, button waits,
 * forecast). The queue rules are ported from
 * Lin_Alg's spaced_repetition.py: review due dates at local midnight (Europe/Stockholm), ladder unlocking,
 * "recall twice" (1 min → 1 h learning steps for a card another card builds on), next_card mixing, the
 * daily new-card limit, the new-card plan and the waits shown on the grade buttons.
 *
 * Pure functions (no DB): `now` is always passed in, so the rules are unit-testable (memorize/test.ts).
 *
 * FSRS settings: FSRS-7 (asked 2026-11-18; the plan said FSRS-6), allowModelOverride false (else FSRS-7's
 * model skips the learning steps), fuzz on, learning steps 1m (prerequisite cards 1m, 1h), relearning 1m.
 * Hard on a new card stays in learning: 1.5 min (30.5 min for a prerequisite card) in ts-fsrs v6.
 */
import { DefaultScheduler } from "ts-fsrs";
import type { Sm2Card } from "./sm2.ts";

export const FSRS_VERSION = "FSRS-7" as const;
export const TZ = "Europe/Stockholm";
/** When nothing is due, a card missed within this window is shown early. */
export const LEARN_AHEAD_MS = 20 * 60 * 1000;
const DAY_MS = 86_400_000;

/** ts-fsrs State. */
export const STATE = { New: 0, Learning: 1, Review: 2, Relearning: 3 } as const;

/** ts-fsrs Card as stored in cards.fsrs (dates as ISO strings). */
export interface FsrsCard {
	stability: number;
	stabilityFast?: number;
	difficulty: number;
	dueAt: string;
	lastReviewAt: string | null;
	state: number;
	scheduleStatus?: string;
	cardId?: string;
	reps: number;
	lapses: number;
	scheduledDays: number;
	learningStep: number;
	[k: string]: unknown;
}

/** Igen / Svårt / Bra / Lätt = 1–4. */
export type Grade = 1 | 2 | 3 | 4;
export const GRADES: Grade[] = [1, 2, 3, 4];
export const GRADE_SV: Record<Grade, string> = { 1: "Igen", 2: "Svårt", 3: "Bra", 4: "Lätt" };

// ---------- local time (Europe/Stockholm) ----------

const fmt = new Intl.DateTimeFormat("en-US", {
	timeZone: TZ,
	hourCycle: "h23",
	year: "numeric",
	month: "numeric",
	day: "numeric",
	hour: "numeric",
	minute: "numeric",
	second: "numeric",
});

function parts(ms: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
	const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
	return { y: +p.year!, m: +p.month!, d: +p.day!, h: +p.hour!, mi: +p.minute!, s: +p.second! };
}

/** Offset of local time from UTC at an instant (ms). */
function offsetMs(ms: number): number {
	const p = parts(ms);
	return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** Local midnight (Stockholm), `days` days after the day containing ms. */
export function dayStart(ms: number, days = 0): number {
	const p = parts(ms);
	const naive = Date.UTC(p.y, p.m - 1, p.d + days);
	let utc = naive - offsetMs(naive);
	utc = naive - offsetMs(utc); // DST: the offset at the result itself
	return utc;
}

/** "YYYY-MM-DD" of the local day. */
export function localDay(ms: number): string {
	const p = parts(ms);
	return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Calendar days from the local day of `from` to that of `to` (DST-safe). */
export function calendarDays(from: number, to: number): number {
	const a = parts(from);
	const b = parts(to);
	return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / DAY_MS);
}

/** '1 min', '3 h', 'idag', '1 d', '12 d' for a card falling due at `due` (Lin_Alg describe_wait). */
export function describeWait(due: number, now: number): string {
	const atMidnight = due === dayStart(due);
	if (due - now < 3_600_000 && !atMidnight) return `${Math.max(1, Math.round((due - now) / 60_000))} min`;
	if (!atMidnight && dayStart(due) === dayStart(now)) return `${Math.round((due - now) / 3_600_000)} h`;
	const days = calendarDays(now, due);
	return days <= 0 ? "idag" : `${days} d`;
}

// ---------- ts-fsrs ----------

export interface FsrsConfig {
	/** Fitted parameters; null = the FSRS-7 defaults. */
	weights: number[] | null;
	retention: number;
}

type Scheduler = Awaited<ReturnType<typeof DefaultScheduler<"FSRS-7">>>;
const cache = new Map<string, Promise<Scheduler>>();

/** A scheduler for the config; prerequisite cards ("recall twice") get the learning steps 1m, 1h. */
export function scheduler(cfg: FsrsConfig, prereq: boolean): Promise<Scheduler> {
	const key = `${prereq}|${cfg.retention}|${cfg.weights?.join(",") ?? "default"}`;
	let s = cache.get(key);
	if (!s) {
		s = DefaultScheduler({
			version: FSRS_VERSION,
			desiredRetention: cfg.retention,
			learningSteps: prereq ? ["1m", "1h"] : ["1m"],
			relearningSteps: ["1m"],
			enableFuzz: true,
			allowModelOverride: false,
			...(cfg.weights ? { weights: cfg.weights } : {}),
		}) as Promise<Scheduler>;
		cache.set(key, s);
		s.catch(() => cache.delete(key));
	}
	return s;
}

function toInput(c: FsrsCard) {
	return { ...c, dueAt: new Date(c.dueAt), lastReviewAt: c.lastReviewAt ? new Date(c.lastReviewAt) : null } as never;
}

function toStored(c: Record<string, unknown>, now: number): FsrsCard {
	const out = JSON.parse(JSON.stringify(c)) as FsrsCard;
	// A review falls due at local midnight of its day (Lin_Alg): ready all of that day.
	if (out.state === STATE.Review) {
		const due = new Date(out.dueAt).getTime();
		out.dueAt = new Date(Math.max(dayStart(due), dayStart(now, 1))).toISOString();
	}
	return out;
}

/** The card's state after a review graded `grade` at `now` (fsrs null = new card). */
export async function review(cfg: FsrsConfig, fsrs: FsrsCard | null, grade: Grade, now: number, prereq: boolean): Promise<FsrsCard> {
	const s = await scheduler(cfg, prereq);
	const at = new Date(now);
	const card = fsrs ? toInput(fsrs) : s.newCard({ now: at });
	const r = s.review({ card, grade: grade as never, now: at });
	return toStored(r.card as unknown as Record<string, unknown>, now);
}

/** Due time (ms) per grade, after midnight rounding: the waits on the grade buttons. */
export async function previewDue(cfg: FsrsConfig, fsrs: FsrsCard | null, now: number, prereq: boolean): Promise<Record<Grade, number>> {
	const s = await scheduler(cfg, prereq);
	const at = new Date(now);
	const card = fsrs ? toInput(fsrs) : s.newCard({ now: at });
	const out = {} as Record<Grade, number>;
	for (const p of s.preview({ card, now: at })) {
		const stored = toStored(p.card as unknown as Record<string, unknown>, now);
		out[Number(p.grade) as Grade] = new Date(stored.dueAt).getTime();
	}
	return out;
}

// ---------- queue (Lin_Alg next_card) ----------

export type QueueKind = "new" | "learning" | "review";

/** The active scheduler (Archive/sm2-switch.md): both states update on every review, this one drives the queue. */
export type Algo = "sm2" | "fsrs";
export const ALGOS: readonly Algo[] = ["sm2", "fsrs"];

/** A card's two schedule states (prereq: another card builds on it; FSRS's 1 h step needs it). */
export interface SchedState {
	fsrs: FsrsCard | null;
	sm2: Sm2Card | null;
	prereq?: boolean;
}

/** The active scheduler's view of a card; null = new in that scheduler. */
export interface Sched {
	due: number;
	kind: "learning" | "review";
	/** In the 1 h second recall of a prerequisite card: not pulled ahead. */
	stepped: boolean;
	/** Last review (ms). */
	last: number;
}

const ms = (s: string | null | undefined) => (s ? new Date(s).getTime() : 0);

export function sched(c: SchedState, algo: Algo): Sched | null {
	if (algo === "sm2") {
		const s = c.sm2;
		if (!s) return null;
		return { due: ms(s.due), kind: s.reps > 0 ? "review" : "learning", stepped: s.reps === 0 && !!s.stepped, last: ms(s.last) };
	}
	const f = c.fsrs;
	if (!f) return null;
	return {
		due: ms(f.dueAt),
		kind: f.state === STATE.Review ? "review" : "learning",
		stepped: !!c.prereq && f.state === STATE.Learning && (f.learningStep ?? 0) >= 1,
		last: ms(f.lastReviewAt),
	};
}

/** A card as the queue sees it. */
export interface QCard extends SchedState {
	id: string;
	introduced_at: string | null;
	paused_until: string | null;
	after_id: string | null;
	/** Another card builds on this one ("recall twice"). */
	prereq: boolean;
}

export function kindOf(c: SchedState, algo: Algo): QueueKind {
	return sched(c, algo)?.kind ?? "new";
}

export const isPaused = (c: QCard, now: number) => ms(c.paused_until) > now;

/** Any card's schedule states (ladder unlocking also looks at cards outside the filter). */
export type StateOf = (id: string) => SchedState | null | undefined;

/** A card with after_id is introduced only once that card is learned (a review) in the active scheduler. */
export function unlocked(c: QCard, stateOf: StateOf, algo: Algo): boolean {
	if (!c.after_id) return true;
	const s = stateOf(c.after_id);
	return !!s && kindOf(s, algo) === "review";
}

/** Cards introduced today (all cards: the daily limit is global). */
export function newToday(introduced: (string | null)[], now: number): number {
	const today = dayStart(now);
	return introduced.filter((t) => t && ms(t) >= today).length;
}

/** Cards from earlier days reviewed today (of the given cards). */
export function reviewedToday(cards: QCard[], now: number, algo: Algo): number {
	const today = dayStart(now);
	return cards.filter((c) => {
		const s = sched(c, algo);
		return s && ms(c.introduced_at) < today && today <= s.last;
	}).length;
}

export interface QueueInput {
	/** The filtered cards in new-card order. */
	cards: QCard[];
	now: number;
	newLimit: number;
	/** Cards introduced today, across all cards. */
	newDone: number;
	/** Kinds of the cards reviewed last (newest last). */
	recent: QueueKind[];
	stateOf: StateOf;
	algo: Algo;
}

export interface QueueCounts {
	due: number;
	newLeft: number;
	learned: number;
	total: number;
	locked: number;
	paused: number;
	/** Earliest due time of a started, unpaused card (done state: "nästa kort om …"). */
	nextDue: number | null;
	/** New cards that could come today if the limit were higher. */
	freshUnlocked: number;
}

/** Started cards (in the active scheduler) with their schedule. */
const withSched = (cards: QCard[], algo: Algo) =>
	cards.flatMap((c) => {
		const s = sched(c, algo);
		return s ? [{ c, s }] : [];
	});

export function counts(q: QueueInput): QueueCounts {
	const active = q.cards.filter((c) => !isPaused(c, q.now));
	const started = withSched(active, q.algo);
	const fresh = active.filter((c) => !sched(c, q.algo));
	const freshUnlocked = fresh.filter((c) => unlocked(c, q.stateOf, q.algo)).length;
	return {
		due: started.filter((x) => x.s.due <= q.now).length,
		newLeft: Math.min(Math.max(0, q.newLimit - q.newDone), freshUnlocked),
		learned: q.cards.filter((c) => kindOf(c, q.algo) === "review").length,
		total: q.cards.length,
		locked: fresh.length - freshUnlocked,
		paused: q.cards.filter((c) => isPaused(c, q.now)).length,
		nextDue: started.length ? Math.min(...started.map((x) => x.s.due)) : null,
		freshUnlocked,
	};
}

/**
 * Lin_Alg next_card: today's reviews and unlocked new cards (in order, while the new-card limit lasts)
 * alternate strictly (review first), with a due learning card in every third slot (r N L r N L …: `recent`
 * holds the kinds shown last). Whatever kind is due fills the other slots once a kind runs out; then come
 * missed cards within the learn-ahead window (not the 1 h second recall). Paused cards are skipped.
 */
export function nextCard(q: QueueInput): QCard | undefined {
	const cards = q.cards.filter((c) => !isPaused(c, q.now));
	const started = withSched(cards, q.algo);
	const dueNow = started.filter((x) => x.s.due <= q.now).sort((a, b) => a.s.due - b.s.due);
	const learning = dueNow.filter((x) => x.s.kind === "learning").map((x) => x.c);
	const reviews = dueNow.filter((x) => x.s.kind === "review").map((x) => x.c);
	const fresh = cards.filter((c) => !sched(c, q.algo) && unlocked(c, q.stateOf, q.algo));
	const newLeft = Math.min(Math.max(0, q.newLimit - q.newDone), fresh.length);
	if (learning.length && (!q.recent.slice(-2).includes("learning") || !(reviews.length || newLeft))) return learning[0];
	if (reviews.length && newLeft) {
		const newTurn = q.newDone < reviewedToday(cards, q.now, q.algo);
		return newTurn ? fresh[0] : reviews[0];
	}
	if (reviews.length) return reviews[0];
	if (newLeft) return fresh[0];
	const soon = started.filter((x) => x.s.kind === "learning" && !x.s.stepped && x.s.due <= q.now + LEARN_AHEAD_MS);
	return soon.sort((a, b) => a.s.due - b.s.due)[0]?.c;
}

/**
 * Lin_Alg intro_days: the day (0 = today) each group's last new card is introduced, when the new cards
 * (their group, in queue order) are taken `todayLeft` today and then `perDay` a day. null = never (limit 0).
 */
export function introDays(freshGroups: string[], todayLeft: number, perDay: number): Map<string, number | null> {
	const last = new Map<string, number | null>();
	freshGroups.forEach((g, i) => {
		if (i < todayLeft) last.set(g, 0);
		else last.set(g, perDay > 0 ? 1 + Math.floor((i - todayLeft) / perDay) : null);
	});
	return last;
}

/** Days from today until a started card is next shown (0 = today, overdue included); pauses count. */
export function dueDay(c: QCard, now: number, algo: Algo): number {
	const at = Math.max(sched(c, algo)?.due ?? now, ms(c.paused_until));
	return Math.max(0, calendarDays(now, at));
}
