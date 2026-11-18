/**
 * Unit tests of the Memorera scheduler (no DB, no model): `npx tsx src/memorize/test.ts` (from server/).
 * Ladder unlocking, the recall-twice step, midnight due dates, next_card mixing, the daily new-card limit,
 * learn-ahead, describe_wait, intro_days and the new-card order.
 */
import assert from "node:assert/strict";
import {
	calendarDays,
	dayStart,
	describeWait,
	type FsrsCard,
	type FsrsConfig,
	introDays,
	localDay,
	nextCard,
	previewDue,
	type QCard,
	type QueueInput,
	review,
	STATE,
	unlocked,
} from "./scheduler.ts";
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
	const byId = new Map(cards.map((c) => [c.id, c.fsrs]));
	return { cards, now: t0, newLimit: 10, newDone: 0, recent: [], fsrsOf: (id) => byId.get(id), ...extra };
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
	assert.equal(unlocked(b, () => null), false, "A new");
	assert.equal(unlocked(b, () => fsrsAt(STATE.Learning, t0)), false, "A learning");
	assert.equal(unlocked(b, () => fsrsAt(STATE.Relearning, t0)), false, "A relearning");
	assert.equal(unlocked(b, () => fsrsAt(STATE.Review, t0 + D)), true, "A learned");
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

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}.`);
