/**
 * Supabase access for Memorera (migration 0013, Archive/memorera.md): cards CRUD, the filter (course content
 * items × topics × card kinds × "bara undervisade"), the queue state per card, reviews, pauses, settings
 * (app_settings 'memorize' and 'fsrs') and the overview data. The scheduling rules are in scheduler.ts.
 */
import { graphStructure } from "../graph/course.ts";
import { getSubjectById, isUuid, type Item, listSubjects, loadGraph, q, type Subject, type Topic } from "../graph/store.ts";
import { supabase } from "../supabase.ts";
import { type AnswerSpec, type AnswerType, checkAnswer, previewVars } from "../sympy/checker.ts";
import { latexToSympy } from "../sympy/latex.ts";
import { ToolError } from "../tools/util.ts";
import type { CardGroupInfo, CardKind, KindGroup, MemorizeCardView, MemorizeFilters, MemorizeOverview, MemorizeSettings, MemorizeState } from "../protocol.ts";
import { type Sm2Card, sm2Preview, sm2Review } from "./sm2.ts";
import {
	type Algo,
	ALGOS,
	calendarDays,
	counts as queueCounts,
	dayStart,
	describeWait,
	dueDay,
	type FsrsCard,
	type FsrsConfig,
	type Grade,
	GRADES,
	introDays,
	isPaused,
	kindOf,
	localDay,
	newToday,
	nextCard,
	previewDue,
	type QCard,
	type QueueKind,
	review,
	sched,
	type SchedState,
	unlocked,
} from "./scheduler.ts";

// ---------- types ----------

export const CARD_KINDS = ["definition", "statement", "proof_steps", "proof", "formula", "method"] as const satisfies readonly CardKind[];
export type { CardKind, KindGroup, MemorizeSettings };

/** Filter groups: Definitioner / Satser / Bevis / Formler & metoder. */
export const KIND_GROUPS = ["definition", "statement", "proof", "formula"] as const satisfies readonly KindGroup[];
export const GROUP_OF: Record<CardKind, KindGroup> = {
	definition: "definition",
	statement: "statement",
	proof_steps: "proof",
	proof: "proof",
	formula: "formula",
	method: "formula",
};
export const GROUP_SV: Record<KindGroup, string> = { definition: "Definitioner", statement: "Satser", proof: "Bevis", formula: "Formler & metoder" };
export const KIND_SV: Record<CardKind, string> = {
	definition: "definition",
	statement: "formulering",
	proof_steps: "bevisets steg",
	proof: "helt bevis",
	formula: "formel",
	method: "metod",
};

/** One SymPy-checked answer field: expected = a correct answer in calculator syntax (validated on create). */
export interface CheckPart {
	label: string | null;
	answer_type: Exclude<AnswerType, "text">;
	spec: AnswerSpec;
	expected: string;
}

export interface CardRow {
	id: string;
	item_id: string;
	kind: CardKind;
	prompt: string;
	answer: string;
	reference: string | null;
	source: string | null;
	check_spec: { parts: CheckPart[] } | null;
	write: boolean;
	after_id: string | null;
	position: number;
	points: number;
	job_id: string | null;
	fsrs: FsrsCard | null;
	/** SM-2 state (Archive/sm2-switch.md); null = new. */
	sm2: Sm2Card | null;
	introduced_at: string | null;
	paused_until: string | null;
	created_at: string;
	updated_at: string;
}

const norm = (c: CardRow): CardRow => ({ ...c, points: Number(c.points) });

// ---------- cards CRUD ----------

export async function findCard(id: string): Promise<CardRow | undefined> {
	if (!isUuid(id)) return undefined;
	const rows = await q<CardRow[]>(supabase.from("cards").select("*").eq("id", id.trim()), "cards");
	return rows[0] ? norm(rows[0]) : undefined;
}

export async function getCard(id: string): Promise<CardRow> {
	if (!isUuid(id)) throw new ToolError(`Invalid card id "${id}".`);
	const c = await findCard(id);
	if (!c) throw new ToolError(`Unknown card ${id}.`);
	return c;
}

export async function cardsOfItems(itemIds: string[]): Promise<CardRow[]> {
	if (itemIds.length === 0) return [];
	const out: CardRow[] = [];
	for (let i = 0; i < itemIds.length; i += 200) {
		const rows = await q<CardRow[]>(supabase.from("cards").select("*").in("item_id", itemIds.slice(i, i + 200)), "cards");
		out.push(...rows.map(norm));
	}
	return out.sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
}

export async function allCards(): Promise<CardRow[]> {
	const rows = await q<CardRow[]>(supabase.from("cards").select("*"), "cards");
	return rows.map(norm);
}

export async function insertCard(row: Partial<CardRow> & Pick<CardRow, "item_id" | "kind" | "prompt" | "answer" | "points">): Promise<CardRow> {
	return norm(await q<CardRow>(supabase.from("cards").insert(row).select("*").single(), "cards"));
}

export async function updateCard(id: string, patch: Partial<Omit<CardRow, "id">>): Promise<CardRow> {
	return norm(await q<CardRow>(supabase.from("cards").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id).select("*").single(), "cards"));
}

export async function deleteCardRow(id: string): Promise<void> {
	await q(supabase.from("cards").delete().eq("id", id), "cards");
}

/** Ids of cards that another card builds on (after_id): they get the "recall twice" learning steps. */
export async function prerequisiteCardIds(): Promise<Set<string>> {
	const rows = await q<{ after_id: string | null }[]>(supabase.from("cards").select("after_id").not("after_id", "is", null), "cards");
	return new Set(rows.map((r) => r.after_id!).filter(Boolean));
}

/**
 * The card's reference: its own, else borrowed down its ladder (Archive/memorera-references.md R2):
 * the card with after_id = this card, then the one after that (up to 2 steps). from = the card it came from.
 * Queries the cards table directly, so the proof card is found even when the filter hides it.
 */
export async function ladderReference(c: Pick<CardRow, "id" | "reference">): Promise<{ reference: string; from: string } | null> {
	if (c.reference) return { reference: c.reference, from: c.id };
	let ids = [c.id];
	for (let step = 0; step < 2 && ids.length; step++) {
		const next = await q<{ id: string; reference: string | null }[]>(
			supabase.from("cards").select("id, reference, position, created_at").in("after_id", ids).order("position").order("created_at"),
			"cards",
		);
		const hit = next.find((n) => n.reference);
		if (hit) return { reference: hit.reference!, from: hit.id };
		ids = next.map((n) => n.id);
	}
	return null;
}

// ---------- SymPy check of a card ----------

/** Run the checker on the card's own expected answers; an error message unless every part is correct. */
export async function validateCheck(parts: CheckPart[]): Promise<string | undefined> {
	for (const [i, p] of parts.entries()) {
		const r = await checkAnswer(p.spec, p.expected);
		if (r.result !== "correct") return `Part ${i + 1}${p.label ? ` (${p.label})` : ""}: the checker says ${r.result} for expected "${p.expected}" (${r.note}).`;
	}
	return undefined;
}

export type CheckOutcome = { result: "correct" | "incorrect" | "undecided"; parts: { result: "correct" | "incorrect" | "undecided"; note: string }[] };

/** POST /api/memorize/check (answers = the fields' LaTeX, converted here): per part the SymPy verdict; overall incorrect if any part is, undecided if any is. */
export async function checkCard(cardId: string, answers: (string | null)[]): Promise<CheckOutcome> {
	const card = await getCard(cardId);
	const parts = card.check_spec?.parts ?? [];
	if (parts.length === 0) throw new ToolError("The card has no SymPy check.");
	if (answers.length !== parts.length) throw new ToolError(`Expected ${parts.length} answers.`);
	const res = await Promise.all(
		parts.map((p, i) => {
			const a = answers[i]?.trim();
			return a ? checkAnswer(p.spec, latexToSympy(p.spec.type, a)) : Promise.resolve({ result: "incorrect" as const, note: "tomt" });
		}),
	);
	const result = res.some((r) => r.result === "incorrect") ? "incorrect" : res.some((r) => r.result === "undecided") ? "undecided" : "correct";
	return { result, parts: res };
}

// ---------- settings ----------

export interface FsrsSetting {
	/** Fitted FSRS-7 parameters; null = defaults. */
	params: number[] | null;
	fitted_at: string | null;
	reviews_at_fit: number;
	/** The last fitting run (also failures). */
	last_result: { at: string; ok: boolean; message: string; reviews?: number; kept?: boolean; old_log_loss?: number; new_log_loss?: number } | null;
}

const DEFAULT_NEW_PER_DAY = 10;
const DEFAULT_RETENTION = 0.9;

async function readSetting<T>(key: string): Promise<Partial<T>> {
	const rows = await q<{ value: Partial<T> }[]>(supabase.from("app_settings").select("value").eq("key", key), "app_settings");
	return rows[0]?.value ?? {};
}

async function writeSetting(key: string, value: unknown): Promise<void> {
	await q(supabase.from("app_settings").upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" }), "app_settings");
}

export async function getSettings(): Promise<MemorizeSettings> {
	const v = await readSetting<MemorizeSettings>("memorize");
	const courses = Array.isArray(v.courses) ? v.courses.filter((x) => typeof x === "string") : (await listSubjects()).map((s) => s.code);
	return {
		courses,
		topics: Array.isArray(v.topics) ? v.topics.filter((x) => typeof x === "string") : null,
		kinds: Array.isArray(v.kinds) ? v.kinds.filter((k): k is KindGroup => (KIND_GROUPS as readonly string[]).includes(k)) : [...KIND_GROUPS],
		taught_only: v.taught_only === true,
		new_per_day: typeof v.new_per_day === "number" && Number.isInteger(v.new_per_day) && v.new_per_day >= 0 ? v.new_per_day : DEFAULT_NEW_PER_DAY,
		retention: typeof v.retention === "number" && v.retention > 0.5 && v.retention < 1 ? v.retention : DEFAULT_RETENTION,
		groups: Array.isArray(v.groups) ? v.groups.filter((x) => typeof x === "string" && isUuid(x)) : [],
		use_filter: v.use_filter !== false,
		scheduler: v.scheduler === "fsrs" ? "fsrs" : "sm2",
	};
}

/** PUT /api/memorize/settings (partial; validated). */
export async function putSettings(patch: Partial<MemorizeSettings>): Promise<MemorizeSettings> {
	const cur = await getSettings();
	const next = { ...cur };
	if (patch.courses !== undefined) {
		if (!Array.isArray(patch.courses) || !patch.courses.every((c) => typeof c === "string")) throw new ToolError("courses must be a list of course codes.");
		next.courses = patch.courses;
	}
	if (patch.topics !== undefined) {
		if (patch.topics !== null && !(Array.isArray(patch.topics) && patch.topics.every((t) => typeof t === "string" && isUuid(t)))) throw new ToolError("topics must be null or a list of topic ids.");
		next.topics = patch.topics;
	}
	if (patch.kinds !== undefined) {
		if (!Array.isArray(patch.kinds) || !patch.kinds.every((k) => (KIND_GROUPS as readonly string[]).includes(k))) throw new ToolError(`kinds must be a list of ${KIND_GROUPS.join(", ")}.`);
		next.kinds = patch.kinds;
	}
	if (patch.taught_only !== undefined) {
		if (typeof patch.taught_only !== "boolean") throw new ToolError("taught_only must be true or false.");
		next.taught_only = patch.taught_only;
	}
	if (patch.new_per_day !== undefined) {
		if (!Number.isInteger(patch.new_per_day) || patch.new_per_day < 0 || patch.new_per_day > 500) throw new ToolError("new_per_day must be an integer 0–500.");
		next.new_per_day = patch.new_per_day;
	}
	if (patch.retention !== undefined) {
		if (typeof patch.retention !== "number" || !(patch.retention >= 0.7 && patch.retention <= 0.97)) throw new ToolError("retention must be 0.70–0.97.");
		next.retention = patch.retention;
	}
	if (patch.groups !== undefined) {
		if (!Array.isArray(patch.groups) || !patch.groups.every((g) => typeof g === "string" && isUuid(g))) throw new ToolError("groups must be a list of group ids.");
		next.groups = [...new Set(patch.groups.map((g) => g.trim()))];
	}
	if (patch.use_filter !== undefined) {
		if (typeof patch.use_filter !== "boolean") throw new ToolError("use_filter must be true or false.");
		next.use_filter = patch.use_filter;
	}
	if (patch.scheduler !== undefined) {
		if (!(ALGOS as readonly unknown[]).includes(patch.scheduler)) throw new ToolError(`scheduler must be ${ALGOS.join(" or ")}.`);
		next.scheduler = patch.scheduler;
	}
	await writeSetting("memorize", next);
	return next;
}

export async function getFsrsSetting(): Promise<FsrsSetting> {
	const v = await readSetting<FsrsSetting>("fsrs");
	return {
		params: Array.isArray(v.params) && v.params.every((x) => typeof x === "number") ? v.params : null,
		fitted_at: typeof v.fitted_at === "string" ? v.fitted_at : null,
		reviews_at_fit: typeof v.reviews_at_fit === "number" ? v.reviews_at_fit : 0,
		last_result: v.last_result ?? null,
	};
}

export async function putFsrsSetting(v: FsrsSetting): Promise<void> {
	await writeSetting("fsrs", v);
}

// ---------- card groups (Archive/card-groups.md) ----------

export interface GroupRow {
	id: string;
	name: string;
	created_at: string;
}

const groupKey = (name: string) => name.trim().toLowerCase();

async function groupRows(): Promise<GroupRow[]> {
	return q<GroupRow[]>(supabase.from("card_groups").select("id, name, created_at"), "card_groups");
}

async function memberships(filter?: { cards?: string[]; groups?: string[] }): Promise<{ group_id: string; card_id: string }[]> {
	const out: { group_id: string; card_id: string }[] = [];
	const run = async (col: "card_id" | "group_id" | null, ids: string[]) => {
		let query = supabase.from("card_group_cards").select("group_id, card_id");
		if (col) query = query.in(col, ids);
		out.push(...(await q<{ group_id: string; card_id: string }[]>(query, "card_group_cards")));
	};
	const ids = filter?.cards ?? filter?.groups;
	const col = filter?.cards ? "card_id" : filter?.groups ? "group_id" : null;
	if (!col) await run(null, []);
	else for (let i = 0; i < ids!.length; i += 200) await run(col, ids!.slice(i, i + 200));
	return out;
}

/** All groups with their card counts, sorted by name. */
export async function listGroups(): Promise<CardGroupInfo[]> {
	const [groups, members] = await Promise.all([groupRows(), memberships()]);
	const n = new Map<string, number>();
	for (const m of members) n.set(m.group_id, (n.get(m.group_id) ?? 0) + 1);
	return groups.map((g) => ({ id: g.id, name: g.name, cards: n.get(g.id) ?? 0 })).sort((a, b) => a.name.localeCompare(b.name, "sv"));
}

async function assertFreeName(name: string, selfId?: string): Promise<string> {
	const n = name.trim();
	if (!n) throw new ToolError("The group name must not be empty.");
	const clash = (await groupRows()).find((g) => groupKey(g.name) === groupKey(n) && g.id !== selfId);
	if (clash) throw new ToolError(`A group named "${clash.name}" already exists.`);
	return n;
}

export async function createGroup(name: string): Promise<GroupRow> {
	const n = await assertFreeName(name);
	return q<GroupRow>(supabase.from("card_groups").insert({ name: n }).select("id, name, created_at").single(), "card_groups");
}

export async function renameGroup(id: string, name: string): Promise<GroupRow> {
	const g = await resolveGroup(id);
	const n = await assertFreeName(name, g.id);
	return q<GroupRow>(supabase.from("card_groups").update({ name: n }).eq("id", g.id).select("id, name, created_at").single(), "card_groups");
}

/** Delete a group (never its cards) and untick it in the settings. */
export async function deleteGroup(id: string): Promise<GroupRow> {
	const g = await resolveGroup(id);
	await q(supabase.from("card_groups").delete().eq("id", g.id), "card_groups");
	const s = await getSettings();
	if (s.groups.includes(g.id)) await putSettings({ groups: s.groups.filter((x) => x !== g.id) });
	return g;
}

/** A group by id or by name (case-insensitive). */
export async function findGroup(ref: string): Promise<GroupRow | undefined> {
	const groups = await groupRows();
	return isUuid(ref) ? groups.find((g) => g.id === ref.trim()) : groups.find((g) => groupKey(g.name) === groupKey(ref));
}

export async function resolveGroup(ref: string): Promise<GroupRow> {
	const g = await findGroup(ref);
	if (!g) throw new ToolError(`Unknown card group "${ref}". Use list_card_groups to see the groups.`);
	return g;
}

/** Group ids of one card. */
export async function groupsOfCard(cardId: string): Promise<string[]> {
	return (await memberships({ cards: [cardId] })).map((m) => m.group_id);
}

/** Group ids per card. */
export async function groupsOfCards(cardIds: string[]): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	if (cardIds.length === 0) return out;
	for (const m of await memberships({ cards: cardIds })) out.set(m.card_id, [...(out.get(m.card_id) ?? []), m.group_id]);
	return out;
}

/** Card ids of the given groups. */
export async function cardsOfGroups(groupIds: string[]): Promise<Set<string>> {
	if (groupIds.length === 0) return new Set();
	return new Set((await memberships({ groups: groupIds })).map((m) => m.card_id));
}

/** Replace one card's memberships (the Grupper popover). */
export async function setCardGroups(cardId: string, groupIds: string[]): Promise<void> {
	const card = await getCard(cardId);
	const all = new Set((await groupRows()).map((g) => g.id));
	const want = [...new Set(groupIds.map((g) => g.trim()))];
	for (const g of want) if (!all.has(g)) throw new ToolError(`Unknown card group ${g}.`);
	const have = await groupsOfCard(card.id);
	const drop = have.filter((g) => !want.includes(g));
	const add = want.filter((g) => !have.includes(g));
	if (drop.length) await q(supabase.from("card_group_cards").delete().eq("card_id", card.id).in("group_id", drop), "card_group_cards");
	if (add.length) await q(supabase.from("card_group_cards").insert(add.map((group_id) => ({ group_id, card_id: card.id }))), "card_group_cards");
}

/** Add cards to a group (already members are skipped). Returns how many were added. */
export async function addToGroup(groupId: string, cardIds: string[]): Promise<number> {
	const ids = [...new Set(cardIds.map((c) => c.trim()))];
	if (ids.length === 0) return 0;
	const have = await cardsOfGroups([groupId]);
	const add = ids.filter((c) => !have.has(c));
	for (let i = 0; i < add.length; i += 200) {
		await q(supabase.from("card_group_cards").insert(add.slice(i, i + 200).map((card_id) => ({ group_id: groupId, card_id }))), "card_group_cards");
	}
	return add.length;
}

/** Remove cards from a group. Returns how many were removed. */
export async function removeFromGroup(groupId: string, cardIds: string[]): Promise<number> {
	const ids = [...new Set(cardIds.map((c) => c.trim()))];
	if (ids.length === 0) return 0;
	const rows = await q<{ card_id: string }[]>(supabase.from("card_group_cards").delete().eq("group_id", groupId).in("card_id", ids).select("card_id"), "card_group_cards");
	return rows.length;
}

export async function groupCount(groupId: string): Promise<number> {
	return (await cardsOfGroups([groupId])).size;
}

export async function fsrsConfig(settings?: MemorizeSettings): Promise<FsrsConfig> {
	const [s, f] = await Promise.all([settings ? Promise.resolve(settings) : getSettings(), getFsrsSetting()]);
	return { weights: f.params, retention: s.retention };
}

// ---------- course data (content items, weeks, topic order, taught) ----------

interface CourseData {
	subject: Subject;
	/** Course content items. */
	content: Set<string>;
	/** Min course week per item. */
	week: Map<string, number>;
	/** Topic place in the course graph (topological, start layer first). */
	topicRank: Map<string, number>;
	/** Item place within its topic (prerequisites first). */
	itemRank: Map<string, number>;
	/** Items taught: done in a teaching run of the course, or their topic marked done. */
	taught: Set<string>;
}

async function courseData(code: string, graph: { topics: Topic[]; items: Item[] }): Promise<CourseData | undefined> {
	let g;
	try {
		g = await graphStructure(code);
	} catch {
		return undefined;
	}
	const s = g.subject;
	const content = new Set([...g.roleOf.entries()].filter(([, r]) => r === "content").map(([id]) => id));
	const [weeks, runs, progress] = await Promise.all([
		q<{ week: number; item_id: string }[]>(supabase.from("week_items").select("week, item_id").eq("subject_id", s.id), "week_items"),
		q<{ plan: { item_id: string; status: string }[] }[]>(supabase.from("teaching_runs").select("plan").eq("subject_id", s.id), "teaching_runs"),
		q<{ topic_id: string }[]>(supabase.from("topic_progress").select("topic_id").eq("subject_id", s.id).eq("done", true), "topic_progress"),
	]);
	const week = new Map<string, number>();
	for (const w of weeks) week.set(w.item_id, Math.min(week.get(w.item_id) ?? Infinity, w.week));
	// Topic order: topological over the kept (non-broken) edges, start layer first, ties by name.
	const names = new Map(g.topics.map((t) => [t.id, t.name]));
	const indeg = new Map(g.topics.map((t) => [t.id, 0]));
	const out = new Map<string, string[]>();
	for (const e of g.edges) {
		if (e.broken) continue;
		indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
		out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
	}
	const topicRank = new Map<string, number>();
	const key = (id: string) => `${g.layer.get(id) === "start" ? 0 : 1}${names.get(id) ?? ""}`;
	let ready = g.topics.filter((t) => (indeg.get(t.id) ?? 0) === 0).map((t) => t.id);
	while (ready.length) {
		ready.sort((a, b) => key(a).localeCompare(key(b), "sv"));
		const t = ready.shift()!;
		topicRank.set(t, topicRank.size);
		for (const n of out.get(t) ?? []) {
			indeg.set(n, indeg.get(n)! - 1);
			if (indeg.get(n) === 0) ready.push(n);
		}
	}
	for (const t of g.topics) if (!topicRank.has(t.id)) topicRank.set(t.id, topicRank.size);
	// Items within a topic: prerequisites first (topological over item edges inside the topic), ties by name.
	const itemRank = new Map<string, number>();
	const byTopic = new Map<string, Item[]>();
	for (const it of graph.items) byTopic.set(it.topic_id, [...(byTopic.get(it.topic_id) ?? []), it]);
	for (const [, its] of byTopic) {
		const ids = new Set(its.map((i) => i.id));
		const deg = new Map(its.map((i) => [i.id, 0]));
		const nxt = new Map<string, string[]>();
		for (const e of g.itemEdges) {
			if (!ids.has(e.item_id) || !ids.has(e.prerequisite_id)) continue;
			deg.set(e.item_id, deg.get(e.item_id)! + 1);
			nxt.set(e.prerequisite_id, [...(nxt.get(e.prerequisite_id) ?? []), e.item_id]);
		}
		const iname = new Map(its.map((i) => [i.id, i.name]));
		let r = its.filter((i) => deg.get(i.id) === 0).map((i) => i.id);
		let n = 0;
		while (r.length) {
			r.sort((a, b) => iname.get(a)!.localeCompare(iname.get(b)!, "sv"));
			const id = r.shift()!;
			itemRank.set(id, n++);
			for (const x of nxt.get(id) ?? []) {
				deg.set(x, deg.get(x)! - 1);
				if (deg.get(x) === 0) r.push(x);
			}
		}
		for (const i of its) if (!itemRank.has(i.id)) itemRank.set(i.id, n++);
	}
	const taught = new Set<string>();
	for (const r of runs) for (const e of r.plan ?? []) if (e.status === "done") taught.add(e.item_id);
	const doneTopics = new Set(progress.map((p) => p.topic_id));
	for (const it of graph.items) if (doneTopics.has(it.topic_id)) taught.add(it.id);
	return { subject: s, content, week, topicRank, itemRank, taught };
}

// ---------- selection (the filtered cards in new-card order) ----------

export interface Selection {
	settings: MemorizeSettings;
	/** Filtered cards in new-card order. */
	cards: CardRow[];
	/** All cards (ladder unlocking + the global new-card limit). */
	all: CardRow[];
	prereq: Set<string>;
	/**
	 * Course code of each filtered card: the first chosen course that has the item as content; for a card that
	 * comes only via a group and no chosen course has it, the first of all courses that does; else absent.
	 */
	courseOf: Map<string, string>;
	/** The chosen courses. */
	courses: CourseData[];
	/** Every course (group cards outside the chosen courses). */
	allCourses: CourseData[];
	graph: { topics: Topic[]; items: Item[] };
}

/**
 * New-card order (plan overview point 3, asked 2026-11-18): week first (items without a week last); within a
 * week the topics take turns (round-robin, ordered by their place in the course graph); within a topic the
 * items in prerequisite order and each item's cards in position (ladder) order.
 */
export function orderCards(
	cards: CardRow[],
	info: (c: CardRow) => { week: number; topic: string; topicRank: number; itemRank: number },
): CardRow[] {
	const byWeek = new Map<number, CardRow[]>();
	for (const c of cards) {
		const w = info(c).week;
		byWeek.set(w, [...(byWeek.get(w) ?? []), c]);
	}
	const out: CardRow[] = [];
	for (const w of [...byWeek.keys()].sort((a, b) => a - b)) {
		const decks = new Map<string, CardRow[]>();
		for (const c of byWeek.get(w)!) {
			const t = info(c).topic;
			decks.set(t, [...(decks.get(t) ?? []), c]);
		}
		const ordered = [...decks.entries()]
			.sort((a, b) => info(a[1][0]!).topicRank - info(b[1][0]!).topicRank)
			.map(([, cs]) => cs.sort((a, b) => info(a).itemRank - info(b).itemRank || a.item_id.localeCompare(b.item_id) || a.position - b.position || a.created_at.localeCompare(b.created_at)));
		const max = Math.max(...ordered.map((d) => d.length));
		for (let i = 0; i < max; i++) for (const d of ordered) if (d[i]) out.push(d[i]!);
	}
	return out;
}

export async function selection(settings?: MemorizeSettings): Promise<Selection> {
	const s = settings ?? (await getSettings());
	const graph = await loadGraph();
	const [all, subjects, grouped] = await Promise.all([allCards(), listSubjects(), cardsOfGroups(s.groups)]);
	const allCourses = (await Promise.all(subjects.map((sub) => courseData(sub.code, graph)))).filter((c): c is CourseData => !!c);
	const courses = s.courses.map((code) => allCourses.find((cd) => cd.subject.code === code)).filter((c): c is CourseData => !!c);
	const prereq = new Set(all.map((c) => c.after_id).filter((x): x is string => !!x));
	const topicOf = new Map(graph.items.map((i) => [i.id, i.topic_id]));
	const courseOf = new Map<string, string>();
	const chosen: CardRow[] = [];
	const kinds = new Set(s.kinds);
	const topics = s.topics ? new Set(s.topics) : null;
	// The normal filter (kinds, topics, course content, taught_only); only when "Använd vanliga filtret" is on.
	const normal = (c: CardRow): CourseData | undefined => {
		if (!s.use_filter || !kinds.has(GROUP_OF[c.kind])) return undefined;
		const topic = topicOf.get(c.item_id);
		if (!topic || (topics && !topics.has(topic))) return undefined;
		return courses.find((cd) => cd.content.has(c.item_id) && (!s.taught_only || cd.taught.has(c.item_id)));
	};
	for (const c of all) {
		const course = normal(c);
		if (course) {
			courseOf.set(c.id, course.subject.code);
			chosen.push(c);
		} else if (grouped.has(c.id)) {
			// A ticked group always gives all its cards (no kinds/topics/taught_only).
			const cd = courses.find((x) => x.content.has(c.item_id)) ?? allCourses.find((x) => x.content.has(c.item_id));
			if (cd) courseOf.set(c.id, cd.subject.code);
			chosen.push(c);
		}
	}
	const byCode = new Map(allCourses.map((c) => [c.subject.code, c]));
	const ordered = orderCards(chosen, (c) => {
		const code = courseOf.get(c.id);
		const cd = code ? byCode.get(code) : undefined;
		const topic = topicOf.get(c.item_id) ?? "";
		if (!cd) return { week: Infinity, topic, topicRank: 9999, itemRank: 9999 };
		return { week: cd.week.get(c.item_id) ?? Infinity, topic, topicRank: cd.topicRank.get(topic) ?? 9999, itemRank: cd.itemRank.get(c.item_id) ?? 9999 };
	});
	return { settings: s, cards: ordered, all, prereq, courseOf, courses, allCourses, graph };
}

const qcard = (c: CardRow, prereq: Set<string>): QCard => ({
	id: c.id,
	fsrs: c.fsrs,
	sm2: c.sm2,
	introduced_at: c.introduced_at,
	paused_until: c.paused_until,
	after_id: c.after_id,
	prereq: prereq.has(c.id),
});

/** Kinds of the last two reviews (any card) in the active scheduler: learning cards get every third slot. */
async function recentKinds(algo: Algo): Promise<QueueKind[]> {
	const rows = await q<{ fsrs_before: FsrsCard | null; sm2_before: Sm2Card | null }[]>(
		supabase.from("card_reviews").select("fsrs_before, sm2_before").order("reviewed_at", { ascending: false }).limit(2),
		"card_reviews",
	);
	return rows.reverse().map((r) => kindOf({ fsrs: r.fsrs_before, sm2: r.sm2_before }, algo));
}

/** Due time per grade in the active scheduler (the waits on the grade buttons). */
async function dueByGrade(c: CardRow, algo: Algo, cfg: FsrsConfig, now: number, prereq: boolean): Promise<Record<Grade, number>> {
	return algo === "sm2" ? sm2Preview(c.sm2, now, prereq) : previewDue(cfg, c.fsrs, now, prereq);
}

/** Started in the active scheduler. */
const started = (c: SchedState, algo: Algo) => sched(c, algo) !== null;

// ---------- the page state ----------

async function cardView(c: CardRow, sel: Selection, cfg: FsrsConfig, now: number): Promise<MemorizeCardView> {
	const item = sel.graph.items.find((i) => i.id === c.item_id);
	const topic = sel.graph.topics.find((t) => t.id === item?.topic_id);
	const algo = sel.settings.scheduler;
	const isNew = !started(c, algo);
	const dues = await dueByGrade(c, algo, cfg, now, sel.prereq.has(c.id));
	const waits = Object.fromEntries(GRADES.map((g) => [g, describeWait(dues[g], now)])) as Record<Grade, string>;
	const caption = [topic?.name, item?.name, c.source, isNew ? "nytt kort" : null].filter(Boolean).join(" · ");
	return {
		id: c.id,
		kind: c.kind,
		kind_sv: KIND_SV[c.kind],
		caption,
		prompt: c.prompt,
		answer: c.answer,
		reference: (await ladderReference(c))?.reference ?? null,
		source: c.source,
		write: c.write,
		points: c.points,
		isNew,
		check: c.check_spec?.parts?.length && !c.write ? c.check_spec.parts.map((p) => ({ label: p.label, answer_type: p.answer_type, ...previewVars(p.spec) })) : null,
		waits,
		item: item?.name ?? "?",
		topic: topic?.name ?? "?",
		groups: await groupsOfCard(c.id),
	};
}

export function fsrsNote(f: FsrsSetting, algo: Algo = "fsrs"): string {
	if (algo === "sm2") return "SM-2: ny Bra 1 d, Lätt 4 d";
	if (!f.params || !f.fitted_at) return "FSRS-parametrar: standard";
	return `FSRS-parametrar: anpassade ${localDay(new Date(f.fitted_at).getTime())}, ${f.reviews_at_fit} repetitioner`;
}

/** GET /api/memorize/state: settings, counts, the card to show (current kept when still valid), FSRS note. */
export async function memorizeState(current?: string): Promise<MemorizeState> {
	const now = Date.now();
	const sel = await selection();
	const algo = sel.settings.scheduler;
	const [fs, recent] = await Promise.all([getFsrsSetting(), recentKinds(algo)]);
	const cfg: FsrsConfig = { weights: fs.params, retention: sel.settings.retention };
	const byId = new Map(sel.all.map((c) => [c.id, c]));
	const input = {
		cards: sel.cards.map((c) => qcard(c, sel.prereq)),
		now,
		newLimit: sel.settings.new_per_day,
		newDone: newToday(
			sel.all.map((c) => c.introduced_at),
			now,
		),
		recent,
		stateOf: (id: string) => byId.get(id),
		algo,
	};
	const k = queueCounts(input);
	let pick: CardRow | undefined;
	if (current && isUuid(current)) {
		const c = sel.cards.find((x) => x.id === current);
		if (c && !isPaused(qcard(c, sel.prereq), now) && (started(c, algo) || unlocked(qcard(c, sel.prereq), input.stateOf, algo))) pick = c;
	}
	if (!pick) {
		const n = nextCard(input);
		pick = n ? byId.get(n.id) : undefined;
	}
	const pausedAll = sel.all.filter((c) => c.paused_until && new Date(c.paused_until).getTime() > now).length;
	return {
		settings: sel.settings,
		counts: { due: k.due, new_left: k.newLeft, learned: k.learned, total: k.total, locked: k.locked, paused: k.paused, paused_all: pausedAll },
		card: pick ? await cardView(pick, sel, cfg, now) : null,
		done: pick
			? null
			: {
					next_in: k.nextDue !== null ? describeWait(k.nextDue, now) : null,
					locked: k.locked,
					raise_limit: k.newLeft === 0 && k.freshUnlocked > 0,
					paused: k.paused,
				},
		fsrs_note: fsrsNote(fs, algo),
		fsrs_error: fs.last_result && !fs.last_result.ok ? fs.last_result.message : null,
	};
}

// ---------- reviews and pauses ----------

export interface ReviewInput {
	card_id: string;
	rating: number;
	answer?: string | null;
	auto_result?: "correct" | "incorrect" | "undecided" | "overridden" | null;
	graded_problem_id?: string | null;
}

/** POST /api/memorize/review: schedule the card, log the review. Returns the stored review id. */
export async function applyReview(input: ReviewInput, now = Date.now()): Promise<{ review_id: string; fsrs: FsrsCard; sm2: Sm2Card }> {
	if (![1, 2, 3, 4].includes(input.rating)) throw new ToolError("rating must be 1–4.");
	if (input.auto_result && !["correct", "incorrect", "undecided", "overridden"].includes(input.auto_result)) throw new ToolError("Invalid auto_result.");
	if (input.graded_problem_id && !isUuid(input.graded_problem_id)) throw new ToolError("Invalid graded_problem_id.");
	const card = await getCard(input.card_id);
	const prereq = (await q<{ id: string }[]>(supabase.from("cards").select("id").eq("after_id", card.id).limit(1), "cards")).length > 0;
	const cfg = await fsrsConfig();
	// Both schedulers update on every review (Archive/sm2-switch.md); the setting only picks the active one.
	const fsrs = await review(cfg, card.fsrs, input.rating as Grade, now, prereq);
	const sm2 = sm2Review(card.sm2, input.rating as Grade, now, prereq);
	const at = new Date(now).toISOString();
	await updateCard(card.id, { fsrs, sm2, introduced_at: card.introduced_at ?? at, paused_until: null });
	const row = await q<{ id: string }>(
		supabase
			.from("card_reviews")
			.insert({
				card_id: card.id,
				rating: input.rating,
				fsrs_before: card.fsrs,
				sm2_before: card.sm2,
				reviewed_at: at,
				answer: input.answer?.trim() || null,
				auto_result: input.auto_result ?? null,
				graded_problem_id: input.graded_problem_id ?? null,
			})
			.select("id")
			.single(),
		"card_reviews",
	);
	return { review_id: row.id, fsrs, sm2 };
}

/** Pausa kortet till imorgon (schedule unchanged). */
export async function pauseCard(cardId: string, now = Date.now()): Promise<void> {
	const card = await getCard(cardId);
	await updateCard(card.id, { paused_until: new Date(dayStart(now, 1)).toISOString() });
}

/** Ta tillbaka pausade kort: every pause ends now. */
export async function unpauseAll(): Promise<number> {
	const rows = await q<{ id: string }[]>(supabase.from("cards").update({ paused_until: null }).not("paused_until", "is", null).select("id"), "cards");
	return rows.length;
}

/** Reset a card's schedule (edit_card with reset_schedule): it is new again. */
export async function resetSchedule(cardId: string): Promise<void> {
	await updateCard(cardId, { fsrs: null, sm2: null, introduced_at: null, paused_until: null });
}

// ---------- overview ----------

const WEEKDAYS = ["sön", "mån", "tis", "ons", "tor", "fre", "lör"];
export function dayLabel(ms: number, now: number): string {
	if (calendarDays(now, ms) === 0) return "idag";
	const [y, m, d] = localDay(ms).split("-").map(Number) as [number, number, number];
	return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d}/${m}`;
}

const clip = (s: string, n: number) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** New-card plan bucket for group cards without a course (no exam). */
const OTHER_COURSE = "Övrigt";

/** GET /api/memorize/overview?horizon=7|14|30. */
export async function memorizeOverview(horizon: number): Promise<MemorizeOverview> {
	const now = Date.now();
	const sel = await selection();
	const algo = sel.settings.scheduler;
	const byId = new Map(sel.all.map((c) => [c.id, c]));
	const stateOf = (id: string) => byId.get(id);
	const days = Array.from({ length: horizon }, (_, i) => dayLabel(dayStart(now, i) + 3_600_000, now));
	const forecast = days.map((day) => ({ day, counts: {} as Partial<Record<KindGroup, number>> }));
	let later = 0;
	for (const c of sel.cards) {
		if (!started(c, algo)) continue;
		const d = dueDay(qcard(c, sel.prereq), now, algo);
		if (d < horizon) {
			const g = GROUP_OF[c.kind];
			forecast[d]!.counts[g] = (forecast[d]!.counts[g] ?? 0) + 1;
		} else later++;
	}
	const exams: MemorizeOverview["exams"] = [];
	const nextExam = new Map<string, number>();
	// Exams on the forecast: the chosen courses. Next exam per course: every course (group cards may belong to
	// a course outside the chosen ones; Archive/card-groups.md).
	const chosenCodes = new Set(sel.courses.map((c) => c.subject.code));
	for (const cd of sel.allCourses) {
		for (const ds of cd.subject.exam_dates ?? []) {
			const t = new Date(`${ds}T12:00:00`).getTime();
			if (Number.isNaN(t)) continue;
			const d = calendarDays(now, t);
			if (d >= 0 && d < horizon && chosenCodes.has(cd.subject.code)) exams.push({ day: days[d]!, course: cd.subject.code });
			if (d >= 0 && (!nextExam.has(cd.subject.code) || t < nextExam.get(cd.subject.code)!)) nextExam.set(cd.subject.code, t);
		}
	}
	// New-card plan per course.
	const newDone = newToday(
		sel.all.map((c) => c.introduced_at),
		now,
	);
	const todayLeft = Math.max(0, sel.settings.new_per_day - newDone);
	const fresh = sel.cards.filter((c) => !started(c, algo));
	const last = introDays(
		fresh.map((c) => sel.courseOf.get(c.id) ?? OTHER_COURSE),
		todayLeft,
		sel.settings.new_per_day,
	);
	const plan = [...last.entries()].map(([course, day]) => {
		const exam = nextExam.get(course) ?? null;
		const doneMs = day === null ? null : dayStart(now, day) + 3_600_000;
		return {
			course,
			fresh: fresh.filter((c) => (sel.courseOf.get(c.id) ?? OTHER_COURSE) === course).length,
			done_day: doneMs === null ? null : dayLabel(doneMs, now),
			exam: exam === null ? null : dayLabel(exam, now),
			ok: doneMs !== null && (exam === null || calendarDays(doneMs, exam) > 0),
			never: day === null,
		};
	});
	const list = sel.cards.map((c) => {
		const item = sel.graph.items.find((i) => i.id === c.item_id);
		const topic = sel.graph.topics.find((t) => t.id === item?.topic_id);
		let status: string;
		const s = sched(c, algo);
		if (!s) status = unlocked(qcard(c, sel.prereq), stateOf, algo) ? "nytt" : "låst tills föregående steg sitter";
		else {
			const paused = c.paused_until && new Date(c.paused_until).getTime() > now ? " · pausat till imorgon" : "";
			const when = s.due <= now ? "nu" : `om ${describeWait(s.due, now)}`;
			const detail =
				algo === "sm2"
					? `intervall ${c.sm2!.interval} d · ease ${c.sm2!.ease.toFixed(2).replace(".", ",")}`
					: `stabilitet ${c.fsrs!.stability.toFixed(1)} d · svårighet ${c.fsrs!.difficulty.toFixed(1)}`;
			status = s.kind === "review" ? `repeteras ${when} · ${detail}${paused}` : `inlärning, ${when}${paused}`;
		}
		return { id: c.id, prompt: clip(c.prompt, 140), kind: KIND_SV[c.kind], topic: topic?.name ?? "?", item: item?.name ?? "?", status };
	});
	return { horizon, days, forecast, later, exams, plan, per_day: sel.settings.new_per_day, list };
}

// ---------- filters ----------

/** GET /api/memorize/filters: all courses; the topics and kinds of the chosen courses, with card counts. */
export async function memorizeFilters(): Promise<MemorizeFilters> {
	const settings = await getSettings();
	const graph = await loadGraph();
	const subjects = await listSubjects();
	const all = await allCards();
	const byItem = new Map<string, CardRow[]>();
	for (const c of all) byItem.set(c.item_id, [...(byItem.get(c.item_id) ?? []), c]);
	const courses: MemorizeFilters["courses"] = [];
	const topics: MemorizeFilters["topics"] = [];
	const kindCount = new Map<KindGroup, number>();
	for (const s of subjects) {
		const cd = await courseData(s.code, graph);
		if (!cd) continue;
		const items = [...cd.content];
		courses.push({ code: s.code, name: s.name, cards: items.reduce((n, id) => n + (byItem.get(id)?.length ?? 0), 0) });
		if (!settings.courses.includes(s.code)) continue;
		const tIds = [...new Set(items.map((id) => graph.items.find((i) => i.id === id)?.topic_id).filter((x): x is string => !!x))];
		tIds.sort((a, b) => (cd.topicRank.get(a) ?? 9999) - (cd.topicRank.get(b) ?? 9999));
		for (const t of tIds) {
			const n = items.filter((id) => graph.items.find((i) => i.id === id)?.topic_id === t).reduce((k, id) => k + (byItem.get(id)?.length ?? 0), 0);
			topics.push({ id: t, name: graph.topics.find((x) => x.id === t)?.name ?? t, course: s.code, cards: n });
		}
		for (const id of items) for (const c of byItem.get(id) ?? []) kindCount.set(GROUP_OF[c.kind], (kindCount.get(GROUP_OF[c.kind]) ?? 0) + 1);
	}
	return { courses, topics, kinds: KIND_GROUPS.map((k) => ({ key: k, label: GROUP_SV[k], cards: kindCount.get(k) ?? 0 })), groups: await listGroups() };
}

// ---------- labels ----------

export async function cardLabel(c: CardRow): Promise<{ item: string; topic: string }> {
	const g = await loadGraph();
	const item = g.items.find((i) => i.id === c.item_id);
	return { item: item?.name ?? "?", topic: g.topics.find((t) => t.id === item?.topic_id)?.name ?? "?" };
}

/** Courses an item is content of (labels in tools). */
export async function itemCourses(itemId: string): Promise<string[]> {
	const rows = await q<{ subject_id: string }[]>(supabase.from("subject_items").select("subject_id").eq("item_id", itemId).eq("role", "content"), "subject_items");
	return Promise.all(rows.map(async (r) => (await getSubjectById(r.subject_id)).code));
}
