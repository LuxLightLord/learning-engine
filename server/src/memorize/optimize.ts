/**
 * Automatic FSRS fitting (Archive/memorera.md §3) with @open-spaced-repetition/binding (FSRS-7, as the scheduler).
 * Runs on Engine start and every 24 h. Fits when the log has ≥ 1000 reviews and (no fit yet, or ≥ 1000 new
 * reviews since the last fit, or ≥ 30 days since it and ≥ 100 new reviews). The new parameters are kept only
 * if they predict the log better (lower log loss with FSRSBinding.evaluate on the whole log, old vs new; as
 * Anki does. evaluateWithTimeSeriesSplits can't score a given parameter set). Errors are stored in
 * app_settings 'fsrs'.last_result and shown on the page; reviews keep working with the old parameters.
 */
import { q } from "../graph/store.ts";
import { supabase } from "../supabase.ts";
import { FSRS_VERSION } from "./scheduler.ts";
import { type FsrsSetting, getFsrsSetting, putFsrsSetting } from "./store.ts";

export const MIN_REVIEWS = 1000;
const STEP_REVIEWS = 1000;
const MONTH_MS = 30 * 86_400_000;
const MONTH_MIN_NEW = 100;
const DAY_MS = 86_400_000;

export interface ReviewLogRow {
	card_id: string;
	rating: number;
	reviewed_at: string;
	/** null = the card was new (also after a schedule reset): a new sequence starts. */
	fsrs_before: unknown | null;
}

/**
 * Review log → FSRS training items: per card sequence (a reset starts a new one), one item per review after
 * the first, holding the sequence so far. deltaT in fractional days (FSRS-7). cardIds group the items.
 */
export async function toItems(rows: ReviewLogRow[]) {
	const b = await import("@open-spaced-repetition/binding");
	const seqs: ReviewLogRow[][] = [];
	const open = new Map<string, ReviewLogRow[]>();
	for (const r of [...rows].sort((a, z) => a.reviewed_at.localeCompare(z.reviewed_at))) {
		let s = open.get(r.card_id);
		if (!s || r.fsrs_before === null) {
			s = [];
			seqs.push(s);
			open.set(r.card_id, s);
		}
		s.push(r);
	}
	const items: InstanceType<typeof b.FSRSBindingItem>[] = [];
	const cardIds: number[] = [];
	seqs.forEach((s, gid) => {
		const reviews = s.map((r, i) =>
			new b.FSRSBindingReview(r.rating, i === 0 ? 0 : Math.max(0, (new Date(r.reviewed_at).getTime() - new Date(s[i - 1]!.reviewed_at).getTime()) / DAY_MS)),
		);
		for (let k = 1; k < reviews.length; k++) {
			items.push(new b.FSRSBindingItem(reviews.slice(0, k + 1)));
			cardIds.push(gid);
		}
	});
	return { items, cardIds };
}

/** Whether a fit is due (the trigger rule). */
export function fitDue(total: number, f: FsrsSetting, now: number): boolean {
	if (total < MIN_REVIEWS) return false;
	if (!f.fitted_at) return true;
	const fresh = total - f.reviews_at_fit;
	if (fresh >= STEP_REVIEWS) return true;
	return now - new Date(f.fitted_at).getTime() >= MONTH_MS && fresh >= MONTH_MIN_NEW;
}

/**
 * Fit on a log and compare with the current parameters. Pure apart from the binding: returns the new setting.
 * Never throws: a failure becomes last_result {ok: false} with the old parameters kept.
 */
export async function fitOn(rows: ReviewLogRow[], cur: FsrsSetting, now = Date.now()): Promise<FsrsSetting> {
	const at = new Date(now).toISOString();
	try {
		const b = await import("@open-spaced-repetition/binding");
		const { FSRS7_DEFAULT_WEIGHTS } = await import("ts-fsrs/models/fsrs-7");
		const { items, cardIds } = await toItems(rows);
		if (items.length === 0) throw new Error("Inga repetitioner att anpassa efter.");
		const fitted = await b.computeParameters(items, { enableShortTerm: true, modelVersion: FSRS_VERSION, numRelearningSteps: 1, cardIds });
		if (!Array.isArray(fitted) || fitted.length !== FSRS7_DEFAULT_WEIGHTS.length || !fitted.every(Number.isFinite)) {
			throw new Error(`Oväntade parametrar (${Array.isArray(fitted) ? fitted.length : "?"} st).`);
		}
		const old = cur.params ?? [...FSRS7_DEFAULT_WEIGHTS];
		const oldEval = new b.FSRSBinding(old).evaluate(items, cardIds);
		const newEval = new b.FSRSBinding(fitted).evaluate(items, cardIds);
		const kept = newEval.logLoss < oldEval.logLoss;
		const message = kept
			? `Nya parametrar sparade (log loss ${newEval.logLoss.toFixed(4)} mot ${oldEval.logLoss.toFixed(4)}).`
			: `De gamla parametrarna förutsäger bättre (log loss ${oldEval.logLoss.toFixed(4)} mot ${newEval.logLoss.toFixed(4)}); de behålls.`;
		return {
			params: kept ? fitted : cur.params,
			fitted_at: at,
			reviews_at_fit: rows.length,
			last_result: { at, ok: true, message, reviews: rows.length, kept, old_log_loss: oldEval.logLoss, new_log_loss: newEval.logLoss },
		};
	} catch (err) {
		return { ...cur, last_result: { at, ok: false, message: `Anpassningen av FSRS misslyckades: ${(err as Error).message ?? String(err)}`, reviews: rows.length } };
	}
}

async function reviewCount(): Promise<number> {
	const { count, error } = await supabase.from("card_reviews").select("id", { count: "exact", head: true });
	if (error) throw new Error(`Supabase (card_reviews): ${error.message}`);
	return count ?? 0;
}

async function reviewLog(): Promise<ReviewLogRow[]> {
	const out: ReviewLogRow[] = [];
	for (let from = 0; ; from += 1000) {
		const rows = await q<ReviewLogRow[]>(
			supabase.from("card_reviews").select("card_id, rating, reviewed_at, fsrs_before").order("reviewed_at").range(from, from + 999),
			"card_reviews",
		);
		out.push(...rows);
		if (rows.length < 1000) return out;
	}
}

let running = false;

/** One check: fit when due. Returns whether a fit ran. */
export async function maybeFit(now = Date.now()): Promise<boolean> {
	if (running) return false;
	running = true;
	try {
		const [total, cur] = await Promise.all([reviewCount(), getFsrsSetting()]);
		if (!fitDue(total, cur, now)) return false;
		console.log(`[memorize] fitting FSRS on ${total} reviews…`);
		const next = await fitOn(await reviewLog(), cur, now);
		await putFsrsSetting(next);
		console.log(`[memorize] ${next.last_result?.message}`);
		return true;
	} catch (err) {
		console.warn(`[memorize] FSRS fit check failed: ${(err as Error).message}`);
		return false;
	} finally {
		running = false;
	}
}

/** On Engine start and then every 24 h. */
export function startOptimizer(): void {
	void maybeFit();
	setInterval(() => void maybeFit(), DAY_MS).unref();
}
