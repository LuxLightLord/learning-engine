/**
 * Unit tests of the Memorera scheduler (no DB, no model): `npx tsx src/memorize/test.ts` (from server/).
 * Ladder unlocking, the recall-twice step, midnight due dates, next_card mixing, the daily new-card limit,
 * learn-ahead, describe_wait, intro_days and the new-card order; the queue runs with algo "fsrs" in the FSRS
 * tests. SM-2 (Archive/sm2-switch.md): Lin_Alg's schedule() (expected values from the Python), the queue with
 * algo "sm2", and the backfill replay.
 */
import assert from "node:assert/strict";
import { replaySm2 } from "./backfillSm2.ts";
import {
	calendarDays,
	counts as queueCounts,
	dayStart,
	describeWait,
	dueDay,
	type FsrsCard,
	type FsrsConfig,
	type Grade,
	introDays,
	localDay,
	nextCard,
	previewDue,
	type QCard,
	type QueueInput,
	review,
	STATE,
	type StateOf,
	unlocked,
} from "./scheduler.ts";
import { type Sm2Card, sm2Preview, sm2Review } from "./sm2.ts";
import { orderCards, type CardRow } from "./store.ts";

const cfg: FsrsConfig = { weights: null, retention: 0.9 };
const MIN = 60_000;
const H = 3_600_000;
const D = 86_400_000;
let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
	try {
		await fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
		process.exitCode = 1;
	}
}

const t0 = new Date("2026-11-18T09:00:00Z").getTime(); // 10:00 Stockholm
const card = (id: string, fsrs: FsrsCard | null, extra: Partial<QCard> = {}): QCard => ({
	id,
	fsrs,
	sm2: null,
	introduced_at: fsrs ? new Date(t0 - 3 * D).toISOString() : null,
	paused_until: null,
	after_id: null,
	prereq: false,
	...extra,
});
const fsrsAt = (state: number, due: number, extra: Partial<FsrsCard> = {}): FsrsCard => ({
	stability: 3,
	stabilityFast: 2.5,
	difficulty: 5,
	dueAt: new Date(due).toISOString(),
	lastReviewAt: new Date(due - 2 * D).toISOString(),
	state,
	reps: 2,
	lapses: 0,
	scheduledDays: 2,
	learningStep: 0,
	...extra,
});
const input = (cards: QCard[], extra: Partial<QueueInput> = {}): QueueInput => {
	const byId = new Map(cards.map((c) => [c.id, c]));
	return { cards, now: t0, newLimit: 10, newDone: 0, recent: [], stateOf: (id) => byId.get(id), algo: "fsrs", ...extra };
};

await test("local midnight and calendar days (incl. DST)", () => {
	assert.equal(new Date(dayStart(t0)).toISOString(), "2026-11-17T23:00:00.000Z");
	assert.equal(new Date(dayStart(t0, 1)).toISOString(), "2026-11-18T23:00:00.000Z");
	const summer = new Date("2026-03-30T10:00:00Z").getTime(); // after the switch to CEST
	assert.equal(new Date(dayStart(summer)).toISOString(), "2026-03-29T22:00:00.000Z");
	assert.equal(new Date(dayStart(new Date("2026-03-28T10:00:00Z").getTime(), 2)).toISOString(), "2026-03-29T22:00:00.000Z");
	assert.equal(calendarDays(new Date("2026-03-28T23:30:00Z").getTime(), new Date("2026-03-29T22:30:00Z").getTime()), 1);
	assert.equal(localDay(t0), "2026-11-18");
});

await test("a normal new card: Bra graduates to a review at local midnight", async () => {
	// One learning step (1m): Bra on the step graduates (as in Anki / Lin_Alg); Igen keeps it at the step.
	const r2 = await review(cfg, null, 3, t0, false);
	assert.equal(r2.state, STATE.Review);
	const again = await review(cfg, null, 1, t0, false);
	assert.equal(again.state, STATE.Learning);
	assert.equal(new Date(again.dueAt).getTime() - t0, MIN);
	const due = new Date(r2.dueAt).getTime();
	assert.equal(due, dayStart(due), "due at local midnight");
	assert.ok(due >= dayStart(t0, 1), "at least tomorrow");
});

await test("recall twice: a prerequisite card comes back after 1 h before it graduates", async () => {
	let c = await review(cfg, null, 3, t0, true);
	assert.equal(c.state, STATE.Learning, "first recall: still learning");
	assert.equal(c.learningStep, 1);
	assert.equal(new Date(c.dueAt).getTime() - t0, H, "due in 1 h");
	c = await review(cfg, c, 3, t0 + H, true);
	assert.equal(c.state, STATE.Review, "graduates on the second recall");
});

await test("Svårt on a new card stays in learning (1.5 min; 30.5 min for a prerequisite card)", async () => {
	const p = await previewDue(cfg, null, t0, false);
	assert.equal(Math.round((p[2] - t0) / 1000), 90);
	const q = await previewDue(cfg, null, t0, true);
	assert.equal(Math.round((q[2] - t0) / MIN * 10) / 10, 30.5);
	assert.equal(describeWait(p[1], t0), "1 min");
});

await test("Igen on a review → relearning, 1 min", async () => {
	const rev = await review(cfg, null, 3, t0 - 5 * D, false);
	const at = new Date(rev.dueAt).getTime() + H;
	const c = await review(cfg, rev, 1, at, false);
	assert.equal(c.state, STATE.Relearning);
	assert.equal(new Date(c.dueAt).getTime() - at, MIN);
	assert.equal(c.lapses, 1);
});

await test("ladder unlocking: introduced only once the earlier card is in Review", () => {
	const b = card("B", null, { after_id: "A" });
	const of = (fsrs: FsrsCard | null): StateOf => () => ({ fsrs, sm2: null });
	assert.equal(unlocked(b, of(null), "fsrs"), false, "A new");
	assert.equal(unlocked(b, of(fsrsAt(STATE.Learning, t0)), "fsrs"), false, "A learning");
	assert.equal(unlocked(b, of(fsrsAt(STATE.Relearning, t0)), "fsrs"), false, "A relearning");
	assert.equal(unlocked(b, of(fsrsAt(STATE.Review, t0 + D)), "fsrs"), true, "A learned");
	const q = input([card("A", null, { prereq: true }), b]);
	assert.equal(nextCard(q)?.id, "A");
	assert.equal(nextCard(input([card("A", fsrsAt(STATE.Learning, t0 + H), { prereq: true }), b]))?.id, undefined, "B locked, A not due");
});

await test("daily new-card limit", () => {
	const cards = [card("n1", null), card("n2", null)];
	assert.equal(nextCard(input(cards, { newLimit: 2, newDone: 2 })), undefined);
	assert.equal(nextCard(input(cards, { newLimit: 3, newDone: 2 }))?.id, "n1");
	assert.equal(nextCard(input(cards, { newLimit: 0 })), undefined);
});

await test("mixing: reviews and new cards alternate (review first), learning every third slot", () => {
	const r1 = card("r1", fsrsAt(STATE.Review, t0 - 2 * H));
	const r2 = card("r2", fsrsAt(STATE.Review, t0 - H));
	const n1 = card("n1", null);
	const l1 = card("l1", fsrsAt(STATE.Learning, t0 - MIN, { reps: 1 }));
	// Nothing reviewed today yet: review first.
	assert.equal(nextCard(input([r1, r2, n1]))?.id, "r1");
	// One earlier-day card reviewed today, no new yet → new card's turn.
	const r0 = card("r0", fsrsAt(STATE.Review, t0 + 5 * D, { lastReviewAt: new Date(t0 - H).toISOString() }));
	assert.equal(nextCard(input([r0, r1, r2, n1]))?.id, "n1");
	assert.equal(nextCard(input([r0, r1, r2, n1], { newDone: 1 }))?.id, "r1", "new done 1 = reviewed 1 → review");
	// A due learning card comes unless one of the last two was learning (and others are due).
	assert.equal(nextCard(input([r1, n1, l1], { recent: ["review", "new"] }))?.id, "l1");
	assert.equal(nextCard(input([r1, n1, l1], { recent: ["learning", "review"] }))?.id, "r1");
	assert.equal(nextCard(input([l1], { recent: ["learning", "learning"] }))?.id, "l1", "only learning left");
});

await test("learn-ahead: a missed card within 20 min comes early, the 1 h second recall doesn't", () => {
	const missed = card("m", fsrsAt(STATE.Relearning, t0 + 10 * MIN));
	assert.equal(nextCard(input([missed]))?.id, "m");
	const far = card("f", fsrsAt(STATE.Relearning, t0 + 30 * MIN));
	assert.equal(nextCard(input([far])), undefined);
	const second = card("s", fsrsAt(STATE.Learning, t0 + 10 * MIN, { learningStep: 1 }), { prereq: true });
	assert.equal(nextCard(input([second])), undefined, "second recall waits");
	const review = card("r", fsrsAt(STATE.Review, t0 + 10 * MIN));
	assert.equal(nextCard(input([review])), undefined, "a review isn't pulled ahead");
});

await test("paused cards are skipped", () => {
	const p = card("p", fsrsAt(STATE.Review, t0 - H), { paused_until: new Date(dayStart(t0, 1)).toISOString() });
	assert.equal(nextCard(input([p])), undefined);
	assert.equal(nextCard(input([p], { now: dayStart(t0, 1) + MIN }))?.id, "p");
});

await test("describe_wait", () => {
	assert.equal(describeWait(t0 + 10 * MIN, t0), "10 min");
	assert.equal(describeWait(t0 + 3 * H, t0), "3 h");
	assert.equal(describeWait(dayStart(t0, 1), t0), "1 d");
	assert.equal(describeWait(dayStart(t0, 12), t0), "12 d");
	assert.equal(describeWait(dayStart(t0, 1), dayStart(t0, 1) - 30 * MIN), "1 d", "23:30: 1 d, not 30 min");
});

await test("intro_days (new-card plan)", () => {
	const m = introDays(["A", "A", "B", "A", "B"], 2, 2);
	assert.equal(m.get("A"), 1);
	assert.equal(m.get("B"), 2);
	assert.equal(introDays(["A", "A"], 0, 0).get("A"), null);
});

await test("new-card order: week, topics round-robin within a week, items, ladder", () => {
	const mk = (id: string, item: string, position: number): CardRow => ({ id, item_id: item, position, created_at: "2026-01-01", kind: "definition" }) as CardRow;
	const info: Record<string, { week: number; topic: string; topicRank: number; itemRank: number }> = {
		i1: { week: 1, topic: "T2", topicRank: 2, itemRank: 0 },
		i2: { week: 1, topic: "T1", topicRank: 1, itemRank: 1 },
		i3: { week: 1, topic: "T1", topicRank: 1, itemRank: 0 },
		i4: { week: 2, topic: "T1", topicRank: 1, itemRank: 2 },
		i5: { week: Infinity, topic: "T3", topicRank: 0, itemRank: 0 },
	};
	const cards = [mk("a", "i1", 0), mk("b", "i2", 0), mk("c", "i3", 2), mk("d", "i3", 1), mk("e", "i4", 0), mk("f", "i5", 0), mk("g", "i1", 1)];
	const order = orderCards(cards, (c) => info[c.item_id]!).map((c) => c.id);
	// Week 1: T1 = [d, c, b] (i3 ladder, then i2), T2 = [a, g] → d a c g b; then week 2: e; then no week: f.
	assert.deepEqual(order, ["d", "a", "c", "g", "b", "e", "f"]);
});

// ---------- SM-2 (Archive/sm2-switch.md) ----------

const sm2At = (reps: number, due: number, extra: Partial<Sm2Card> = {}): Sm2Card => ({
	reps,
	interval: reps ? 3 : 0,
	ease: 2.5,
	due: new Date(due).toISOString(),
	last: new Date(due - 2 * D).toISOString(),
	lapses: 0,
	reviews: reps + 1,
	stepped: false,
	...extra,
});
const sm2Card = (id: string, sm2: Sm2Card | null, extra: Partial<QCard> = {}): QCard => ({
	...card(id, null, extra),
	introduced_at: sm2 ? new Date(t0 - 3 * D).toISOString() : null,
	sm2,
	...extra,
});
const sm2Input = (cards: QCard[], extra: Partial<QueueInput> = {}) => input(cards, { algo: "sm2", ...extra });

await test("SM-2 new card: Igen 1 min, Svårt 10 min, Bra 1 d, Lätt 4 d (at local midnight)", () => {
	const p = sm2Preview(null, t0, false);
	assert.equal(p[1] - t0, MIN);
	assert.equal(p[2] - t0, 10 * MIN);
	assert.equal(p[3], dayStart(t0, 1));
	assert.equal(p[4], dayStart(t0, 4));
	assert.equal(describeWait(p[3], t0), "1 d");
	assert.equal(describeWait(p[4], t0), "4 d");
	const good = sm2Review(null, 3, t0, false);
	assert.deepEqual([good.reps, good.interval, good.ease, good.reviews, good.lapses], [1, 1, 2.5, 1, 0]);
	const hard = sm2Review(null, 2, t0, false);
	assert.deepEqual([hard.reps, hard.interval, hard.ease], [0, 0, 2.5], "Svårt on a new card: no ease change, still learning");
});

await test("SM-2 matches Lin_Alg schedule() on a grade sequence (intervals, ease, lapses)", () => {
	// Expected values from Lin_Alg spaced_repetition.py, each review 1 h after the card fell due.
	const grades: Grade[] = [3, 3, 3, 4, 2, 3, 1, 3, 3, 4, 3];
	const want = [
		[1, 1, 2.5, 0],
		[2, 3, 2.5, 0],
		[3, 8, 2.5, 0],
		[4, 26, 2.65, 0],
		[5, 31, 2.5, 0],
		[6, 78, 2.5, 0],
		[0, 0, 2.3, 1],
		[1, 1, 2.3, 1],
		[2, 3, 2.3, 1],
		[3, 9, 2.45, 1],
		[4, 22, 2.45, 1],
	];
	let s: Sm2Card | null = null;
	let now = t0;
	grades.forEach((g, i) => {
		s = sm2Review(s, g, now, false);
		assert.deepEqual([s.reps, s.interval, Math.round(s.ease * 1e4) / 1e4, s.lapses], want[i], `review ${i + 1}`);
		const due = new Date(s.due).getTime();
		if (s.interval) assert.equal(due, dayStart(now, s.interval), "due at local midnight");
		else assert.equal(due - now, MIN, "Igen: 1 min");
		now = due + H;
	});
	// Python round() is half to even: interval 5 · ease 2.5 = 12.5 → 12.
	const i5 = sm2At(2, t0, { interval: 5 });
	assert.deepEqual(([2, 3, 4] as Grade[]).map((g) => sm2Review(i5, g, t0, false).interval), [6, 12, 16]);
	assert.equal(sm2Review(sm2At(2, t0, { ease: 1.35 }), 1, t0, false).ease, 1.3, "ease floor 1.3");
});

await test("SM-2 Igen on a learned card → relearning (1 min), a lapse; Bra then gives 1 d", () => {
	const learned = sm2At(3, t0, { interval: 8 });
	const again = sm2Review(learned, 1, t0, false);
	assert.deepEqual([again.reps, again.interval, again.lapses, again.stepped], [0, 0, 1, false]);
	assert.equal(new Date(again.due).getTime() - t0, MIN);
	assert.equal(Math.round(again.ease * 100) / 100, 2.3);
	const back = sm2Review(again, 3, t0 + MIN, false);
	assert.deepEqual([back.reps, back.interval], [1, 1]);
	assert.equal(sm2Review(null, 1, t0, false).lapses, 0, "Igen on a new card is no lapse");
});

await test("SM-2 recall twice: a prerequisite card comes back after 1 h, then graduates", () => {
	const first = sm2Review(null, 3, t0, true);
	assert.deepEqual([first.reps, first.stepped], [0, true]);
	assert.equal(new Date(first.due).getTime() - t0, H);
	assert.equal(sm2Preview(null, t0, true)[4] - t0, H, "Lätt also steps");
	const second = sm2Review(first, 3, t0 + H, true);
	assert.deepEqual([second.reps, second.interval], [1, 1]);
	assert.equal(new Date(second.due).getTime(), dayStart(t0 + H, 1));
	const missed = sm2Review(first, 1, t0 + H, true);
	assert.equal(missed.stepped, false, "Igen: the step starts over");
	assert.equal(new Date(sm2Review(missed, 3, t0 + H + MIN, true).due).getTime() - (t0 + H + MIN), H);
});

await test("SM-2 queue: unlocking, learned count, learn-ahead skips the 1 h recall", () => {
	const b = sm2Card("B", null, { after_id: "A" });
	const of = (sm2: Sm2Card | null): StateOf => () => ({ fsrs: null, sm2 });
	assert.equal(unlocked(b, of(null), "sm2"), false, "A new");
	assert.equal(unlocked(b, of(sm2At(0, t0 + H, { stepped: true })), "sm2"), false, "A in its step");
	assert.equal(unlocked(b, of(sm2At(1, t0 + D)), "sm2"), true, "A learned");
	// The FSRS state is ignored under SM-2 (and vice versa).
	const onlyFsrs: StateOf = () => ({ fsrs: fsrsAt(STATE.Review, t0 + D), sm2: null });
	assert.equal(unlocked(b, onlyFsrs, "sm2"), false);
	assert.equal(unlocked(b, onlyFsrs, "fsrs"), true);
	const a = sm2Card("A", null, { prereq: true });
	assert.equal(nextCard(sm2Input([a, b]))?.id, "A");
	const stepped = sm2Card("A", sm2At(0, t0 + 10 * MIN, { stepped: true }), { prereq: true });
	assert.equal(nextCard(sm2Input([stepped, b])), undefined, "second recall waits, B locked");
	const missed = sm2Card("m", sm2At(0, t0 + 10 * MIN));
	assert.equal(nextCard(sm2Input([missed]))?.id, "m", "a missed card within 20 min comes early");
	const review = sm2Card("r", sm2At(2, t0 + 10 * MIN));
	assert.equal(nextCard(sm2Input([review])), undefined, "a review isn't pulled ahead");
	// Mixing as under FSRS: review first, then a new card once an earlier-day card was reviewed today.
	const r1 = sm2Card("r1", sm2At(2, t0 - H));
	const n1 = sm2Card("n1", null);
	assert.equal(nextCard(sm2Input([r1, n1]))?.id, "r1");
	const r0 = sm2Card("r0", sm2At(2, t0 + 5 * D, { last: new Date(t0 - H).toISOString() }));
	assert.equal(nextCard(sm2Input([r0, r1, n1]))?.id, "n1");
	const k = queueCounts(sm2Input([r0, r1, n1, stepped]));
	assert.deepEqual([k.due, k.learned, k.newLeft], [1, 2, 1]);
	assert.equal(dueDay(r0, t0, "sm2"), 5);
});

await test("backfill: replaying a review log (with a reset) gives Lin_Alg's state", () => {
	const at = (ms: number) => new Date(ms).toISOString();
	const f = { state: 2 };
	const rows = [
		{ id: "1", rating: 3, reviewed_at: at(t0 - 20 * D), fsrs_before: null },
		{ id: "2", rating: 3, reviewed_at: at(t0 - 19 * D), fsrs_before: f },
		{ id: "3", rating: 1, reviewed_at: at(t0 - 16 * D), fsrs_before: f },
		// a schedule reset: a new sequence starts
		{ id: "4", rating: 4, reviewed_at: at(t0 - 10 * D), fsrs_before: null },
		{ id: "5", rating: 3, reviewed_at: at(t0 - 6 * D), fsrs_before: f },
	];
	const { before, after } = replaySm2([...rows].reverse(), false);
	assert.equal(before.get("1"), null);
	assert.equal(before.get("2")?.interval, 1);
	assert.equal(before.get("3")?.interval, 3);
	assert.equal(before.get("4"), null, "reset");
	assert.deepEqual([before.get("5")?.reps, before.get("5")?.interval, before.get("5")?.ease], [1, 4, 2.65]);
	// Lätt (4 d, ease 2.65) then Bra: max(5, round(4·1.2)=5)=5, max(6, round(4·2.65)=11) = 11.
	assert.deepEqual([after?.reps, after?.interval, after?.lapses, after?.reviews], [2, 11, 0, 2]);
	assert.equal(after?.due, at(dayStart(t0 - 6 * D, 11)));
	const step = replaySm2([{ id: "1", rating: 3, reviewed_at: at(t0), fsrs_before: null }], true);
	assert.equal(step.after?.stepped, true, "prereq: the 1 h step");
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}.`);
