/**
 * One-time backfill of the SM-2 states (Archive/sm2-switch.md §3), after migration 0015_sm2: for each card, its
 * card_reviews are replayed in time order through sm2Review. A row with fsrs_before = null starts a new
 * sequence (a schedule reset; the same rule as the FSRS optimizer). prereq = whether another card builds on
 * the card now. Writes cards.sm2 (null when the card's schedule is reset now, i.e. fsrs is null) and each
 * row's sm2_before. Cards without reviews stay null.
 *
 *   npm run backfill-sm2                 what would be written (changes nothing; same as --show)
 *   npm run backfill-sm2 -- --show       the same, with every card's resulting state
 *   npm run backfill-sm2 -- --apply      write it
 */
import { q } from "../graph/store.ts";
import { supabase } from "../supabase.ts";
import type { Grade } from "./scheduler.ts";
import { type Sm2Card, sm2Review } from "./sm2.ts";

export interface ReplayRow {
	id: string;
	rating: number;
	reviewed_at: string;
	fsrs_before: unknown | null;
}

/** Replay one card's review log: the SM-2 state before each row and after the last one. */
export function replaySm2(rows: ReplayRow[], prereq: boolean): { before: Map<string, Sm2Card | null>; after: Sm2Card | null } {
	const before = new Map<string, Sm2Card | null>();
	let s: Sm2Card | null = null;
	for (const r of [...rows].sort((a, z) => a.reviewed_at.localeCompare(z.reviewed_at))) {
		if (r.fsrs_before === null) s = null;
		before.set(r.id, s);
		s = sm2Review(s, r.rating as Grade, new Date(r.reviewed_at).getTime(), prereq);
	}
	return { before, after: s };
}

async function page<T>(table: string, cols: string): Promise<T[]> {
	const out: T[] = [];
	for (let from = 0; ; from += 1000) {
		const rows = await q<T[]>(supabase.from(table).select(cols).order("id").range(from, from + 999) as never, table);
		out.push(...rows);
		if (rows.length < 1000) return out;
	}
}

async function main() {
	const args = process.argv.slice(2);
	const apply = args.includes("--apply");
	const show = args.includes("--show");
	const cards = await page<{ id: string; prompt: string; after_id: string | null; fsrs: unknown | null; sm2: Sm2Card | null }>("cards", "id, prompt, after_id, fsrs, sm2");
	const reviews = await page<ReplayRow & { card_id: string }>("card_reviews", "id, card_id, rating, reviewed_at, fsrs_before");
	const prereq = new Set(cards.map((c) => c.after_id).filter((x): x is string => !!x));
	const byCard = new Map<string, (ReplayRow & { card_id: string })[]>();
	for (const r of reviews) byCard.set(r.card_id, [...(byCard.get(r.card_id) ?? []), r]);
	const plan = cards
		.filter((c) => byCard.has(c.id))
		.map((c) => {
			const { before, after } = replaySm2(byCard.get(c.id)!, prereq.has(c.id));
			// A card whose schedule is reset now (fsrs null) is new in SM-2 as well.
			return { card: c, before, sm2: c.fsrs === null ? null : after };
		});
	console.log(`Cards: ${cards.length}, with reviews: ${plan.length}; reviews: ${reviews.length}.`);
	const learned = plan.filter((p) => p.sm2 && p.sm2.reps > 0).length;
	const learning = plan.filter((p) => p.sm2 && p.sm2.reps === 0).length;
	console.log(`SM-2 after the replay: ${learned} learned, ${learning} learning, ${plan.length - learned - learning} new (reset).`);
	if (show) {
		for (const p of plan) {
			const s = p.sm2;
			const t = p.card.prompt.replace(/\s+/g, " ").slice(0, 60);
			console.log(
				`- [${p.card.id}] ${byCard.get(p.card.id)!.length} reviews → ${s ? `reps ${s.reps}, interval ${s.interval} d, ease ${s.ease.toFixed(2)}, lapses ${s.lapses}, due ${s.due}` : "null"} · ${t}`,
			);
		}
	}
	if (!apply) {
		console.log("Nothing written (run with --apply to write).");
		return;
	}
	let n = 0;
	for (const p of plan) {
		await q(supabase.from("cards").update({ sm2: p.sm2 }).eq("id", p.card.id), "cards");
		for (const [id, s] of p.before) {
			await q(supabase.from("card_reviews").update({ sm2_before: s }).eq("id", id), "card_reviews");
			n++;
		}
	}
	console.log(`Written: ${plan.length} cards, ${n} review rows.`);
}

if (process.argv[1] && /backfillSm2\.ts$/.test(process.argv[1])) {
	main().catch((err) => {
		console.error(`✗ ${(err as Error).message}`);
		process.exit(1);
	});
}
