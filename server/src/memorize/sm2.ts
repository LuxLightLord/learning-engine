/**
 * SM-2 scheduler for Memorera (Archive/sm2-switch.md §2): a 1:1 port of Lin_Alg's spaced_repetition.py
 * `schedule()`. Pure (no DB): `now` is passed in.
 *
 * New card: Igen 1 min, Svårt 10 min, Bra 1 d, Lätt 4 d. Afterwards: Svårt = max(i+1, i·1.2),
 * Bra = max(Svårt+1, i·ease), Lätt = max(Bra+1, i·ease·1.3). Ease starts at 2.5 (min 1.3): Svårt −0.15,
 * Lätt +0.15, Igen −0.2 (and back to relearning). No fuzz; intervals are whole days due at local midnight.
 * A prerequisite card (another card builds on it) passed for the first time while learning comes back after
 * 1 h instead of graduating ("recall twice"). Rounding is Python's round() (half to even), as in Lin_Alg.
 */
import { dayStart, type Grade } from "./scheduler.ts";

export const START_EASE = 2.5;
export const MIN_EASE = 1.3;
const AGAIN_MS = 60_000;
const HARD_NEW_MS = 600_000;
const STEP_MS = 3_600_000;
const NEW_DAYS = { 3: 1, 4: 4 } as const;

/** SM-2 state as stored in cards.sm2 (times as ISO strings). reps 0 = learning/relearning, > 0 = review. */
export interface Sm2Card {
	reps: number;
	interval: number;
	ease: number;
	due: string;
	last: string;
	lapses: number;
	reviews: number;
	stepped: boolean;
}

/** Python round(): half to even. */
export function pyRound(x: number): number {
	const f = Math.floor(x);
	const d = x - f;
	if (d > 0.5) return f + 1;
	if (d < 0.5) return f;
	return f % 2 === 0 ? f : f + 1;
}

/** The card's state after a review graded `grade` at `now` (state null = new card). Lin_Alg schedule(). */
export function sm2Review(state: Sm2Card | null, grade: Grade, now: number, prereq: boolean): Sm2Card {
	const reps = state?.reps ?? 0;
	const interval = state?.interval ?? 0;
	let ease = state?.ease ?? START_EASE;
	const iso = (ms: number) => new Date(ms).toISOString();
	const base: Sm2Card = {
		reps,
		interval,
		ease,
		due: state?.due ?? iso(now),
		last: iso(now),
		lapses: state?.lapses ?? 0,
		reviews: (state?.reviews ?? 0) + 1,
		stepped: state?.stepped ?? false,
	};
	if (grade === 1) {
		return { ...base, reps: 0, interval: 0, ease: Math.max(MIN_EASE, ease - 0.2), due: iso(now + AGAIN_MS), lapses: base.lapses + (reps ? 1 : 0), stepped: false };
	}
	if (reps === 0 && prereq && (grade === 3 || grade === 4) && !base.stepped) {
		return { ...base, reps: 0, interval: 0, ease, due: iso(now + STEP_MS), stepped: true };
	}
	let days: number;
	if (reps === 0) {
		// new, or relearning after a miss
		if (grade === 2) return { ...base, reps: 0, interval: 0, ease, due: iso(now + HARD_NEW_MS) };
		days = NEW_DAYS[grade];
	} else {
		const hard = Math.max(interval + 1, pyRound(interval * 1.2));
		const good = Math.max(hard + 1, pyRound(interval * ease));
		days = grade === 2 ? hard : grade === 3 ? good : Math.max(good + 1, pyRound(interval * ease * 1.3));
	}
	ease += grade === 2 ? -0.15 : grade === 4 ? 0.15 : 0;
	return { ...base, reps: reps + 1, interval: days, ease: Math.max(MIN_EASE, ease), due: iso(dayStart(now, days)) };
}

/** Due time (ms) per grade: the waits on the grade buttons. */
export function sm2Preview(state: Sm2Card | null, now: number, prereq: boolean): Record<Grade, number> {
	const out = {} as Record<Grade, number>;
	for (const g of [1, 2, 3, 4] as Grade[]) out[g] = new Date(sm2Review(state, g, now, prereq).due).getTime();
	return out;
}
