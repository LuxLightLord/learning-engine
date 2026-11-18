/**
 * Memorera scheduler (Plans/memorera.md §3): ts-fsrs (FSRS-7) with Lin_Alg's rules on top, ported from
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

/** A card as the queue sees it. */
export interface QCard {
	id: string;
	fsrs: FsrsCard | null;
	introduced_at: string | null;
	paused_until: string | null;
	after_id: string | null;
	/** Another card builds on this one (learning steps 1m, 1h). */
	prereq: boolean;
}

export function kindOf(fsrs: FsrsCard | null): QueueKind {
	if (!fsrs) return "new";
	return fsrs.state === STATE.Review ? "review" : "learning";
}

const due = (c: QCard) => new Date(c.fsrs!.dueAt).getTime();
const ms = (s: string | null) => (s ? new Date(s).getTime() : 0);

export const isPaused = (c: QCard, now: number) => ms(c.paused_until) > now;

/** A card with after_id is introduced only once that card is learned (state Review). fsrsOf: any card's state. */
export function unlocked(c: QCard, fsrsOf: (id: string) => FsrsCard | null | undefined): boolean {
	if (!c.after_id) return true;
	return fsrsOf(c.after_id)?.state === STATE.Review;
}

/** In the second learning step (the 1 h recall of a prerequisite card): not pulled ahead. */
function stepped(c: QCard): boolean {
	return c.prereq && c.fsrs?.state === STATE.Learning && (c.fsrs.learningStep ?? 0) >= 1;
}

/** Cards introduced today (all cards: the daily limit is global). */
export function newToday(introduced: (string | null)[], now: number): number {
	const today = dayStart(now);
	return introduced.filter((t) => t && ms(t) >= today).length;
}

/** Cards from earlier days reviewed today (of the given cards). */
export function reviewedToday(cards: QCard[], now: number): number {
	const today = dayStart(now);
	return cards.filter((c) => c.fsrs && ms(c.introduced_at) < today && today <= ms(c.fsrs.lastReviewAt)).length;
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
	/** fsrs state of any card (ladder unlocking also looks at cards outside the filter). */
	fsrsOf: (id: string) => FsrsCard | null | undefined;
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

export function counts(q: QueueInput): QueueCounts {
	const active = q.cards.filter((c) => !isPaused(c, q.now));
	const started = active.filter((c) => c.fsrs);
	const fresh = active.filter((c) => !c.fsrs);
	const freshUnlocked = fresh.filter((c) => unlocked(c, q.fsrsOf)).length;
	return {
		due: started.filter((c) => due(c) <= q.now).length,
		newLeft: Math.min(Math.max(0, q.newLimit - q.newDone), freshUnlocked),
		learned: q.cards.filter((c) => c.fsrs?.state === STATE.Review).length,
		total: q.cards.length,
		locked: fresh.length - freshUnlocked,
		paused: q.cards.filter((c) => isPaused(c, q.now)).length,
		nextDue: started.length ? Math.min(...started.map(due)) : null,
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
	const started = cards.filter((c) => c.fsrs);
	const dueNow = started.filter((c) => due(c) <= q.now).sort((a, b) => due(a) - due(b));
	const learning = dueNow.filter((c) => kindOf(c.fsrs) === "learning");
	const reviews = dueNow.filter((c) => kindOf(c.fsrs) === "review");
	const fresh = cards.filter((c) => !c.fsrs && unlocked(c, q.fsrsOf));
	const newLeft = Math.min(Math.max(0, q.newLimit - q.newDone), fresh.length);
	if (learning.length && (!q.recent.slice(-2).includes("learning") || !(reviews.length || newLeft))) return learning[0];
	if (reviews.length && newLeft) {
		const newTurn = q.newDone < reviewedToday(cards, q.now);
		return newTurn ? fresh[0] : reviews[0];
	}
	if (reviews.length) return reviews[0];
	if (newLeft) return fresh[0];
	const soon = started.filter((c) => kindOf(c.fsrs) === "learning" && !stepped(c) && due(c) <= q.now + LEARN_AHEAD_MS);
	return soon.sort((a, b) => due(a) - due(b))[0];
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

/** Days from today until the card is next shown (0 = today, overdue included); pauses count. */
export function dueDay(c: QCard, now: number): number {
	const at = Math.max(due(c), ms(c.paused_until));
	return Math.max(0, calendarDays(now, at));
}
