/**
 * Pause reminder (from Lin_Alg): points of answered cards (quiz + exercise attempts, plus graded handwritten work
 * of tenta checks and free gradings; mocks and Memorera hand-ins don't count; Memorera reviews count once per card) in the rolling last
 * hour since the last pause, the threshold and the last pause time (app_settings 'pause', migration 0008).
 * The web app sums the entries itself (a tick shrinks the window); open chats get a fresh state on each
 * emitPauseChanged().
 */
import { q } from "./graph/store.ts";
import { supabase } from "./supabase.ts";

const KEY = "pause";
const DEFAULT_THRESHOLD = 10;
const WINDOW_MS = 60 * 60 * 1000;

export interface PauseState {
	threshold: number;
	taken_at: string | null;
	entries: { at: string; points: number }[];
}

type PauseSetting = { threshold: number; taken_at: string | null };

async function readSetting(): Promise<PauseSetting> {
	const rows = await q<{ value: Partial<PauseSetting> }[]>(supabase.from("app_settings").select("value").eq("key", KEY), "app_settings");
	const v = rows[0]?.value ?? {};
	return {
		threshold: typeof v.threshold === "number" && v.threshold >= 1 ? v.threshold : DEFAULT_THRESHOLD,
		taken_at: typeof v.taken_at === "string" ? v.taken_at : null,
	};
}

async function writeSetting(value: PauseSetting): Promise<void> {
	await q(supabase.from("app_settings").upsert({ key: KEY, value, updated_at: new Date().toISOString() }, { onConflict: "key" }), "app_settings");
}

export async function getPauseState(): Promise<PauseState> {
	const { threshold, taken_at } = await readSetting();
	const hourAgo = Date.now() - WINDOW_MS;
	const since = new Date(taken_at ? Math.max(hourAgo, new Date(taken_at).getTime()) : hourAgo).toISOString();
	const [quiz, exercise, graded, cards] = await Promise.all([
		q<{ answered_at: string; points: number | null }[]>(
			supabase.from("quiz_attempts").select("answered_at, points").not("answer_index", "is", null).gt("answered_at", since),
			"quiz_attempts",
		),
		q<{ answered_at: string; exercises: { points: number | null } | null }[]>(
			supabase.from("exercise_attempts").select("answered_at, exercises(points)").not("answer", "is", null).gt("answered_at", since) as any,
			"exercise_attempts",
		),
		// Graded handwritten work (Grader): tenta checks and free gradings count with their max points; mocks don't.
		q<{ graded_at: string; max_points: number }[]>(
			supabase
				.from("graded_problems")
				.select("graded_at, max_points, grading_runs!inner(kind)")
				.not("grading_runs.kind", "in", "(mock,card)")
				.gt("graded_at", since) as any,
			"graded_problems",
		),
		// Memorera reviews (Archive/memorera.md): a card counts its points once per card within the hour (Lin_Alg's
		// dedupe: the first review in the window); its hand-in grading (kind card) doesn't count on top.
		q<{ card_id: string; reviewed_at: string; cards: { points: number } | null }[]>(
			supabase
				.from("card_reviews")
				.select("card_id, reviewed_at, cards(points)")
				.gt("reviewed_at", new Date(hourAgo).toISOString())
				.order("reviewed_at") as any,
			"card_reviews",
		),
	]);
	const firstPerCard = new Map<string, { at: string; points: number }>();
	for (const r of cards) if (!firstPerCard.has(r.card_id)) firstPerCard.set(r.card_id, { at: r.reviewed_at, points: Number(r.cards?.points ?? 0) });
	const sinceMs = new Date(since).getTime();
	const entries = [
		...quiz.map((r) => ({ at: r.answered_at, points: Number(r.points ?? 0) })),
		...exercise.map((r) => ({ at: r.answered_at, points: Number(r.exercises?.points ?? 0) })),
		...graded.map((r) => ({ at: r.graded_at, points: Number(r.max_points ?? 0) })),
		...[...firstPerCard.values()].filter((e) => new Date(e.at).getTime() > sinceMs),
	].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
	return { threshold, taken_at, entries };
}

/** Threshold in points per hour (integer ≥ 1). */
export async function setThreshold(n: number): Promise<void> {
	if (!Number.isInteger(n) || n < 1) throw new Error("The threshold must be an integer ≥ 1.");
	const cur = await readSetting();
	await writeSetting({ ...cur, threshold: n });
	emitPauseChanged();
}

/** "Jag har tagit en paus": points answered before now no longer count. */
export async function takePause(): Promise<void> {
	const cur = await readSetting();
	await writeSetting({ ...cur, taken_at: new Date().toISOString() });
	emitPauseChanged();
}

// ---------- change notifications (like events.ts) ----------

type Listener = () => void;
const listeners = new Set<Listener>();

export function onPauseChanged(fn: Listener): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** A card was answered or the pause setting changed: listeners send a fresh state. */
export function emitPauseChanged(): void {
	for (const l of listeners) l();
}
