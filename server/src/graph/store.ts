/**
 * Supabase access for subjects, the knowledge graph, documents and exams (migration 0002).
 * Pure data access + graph rules (unique names, acyclic prerequisites). Note rendering is in vault/knowledge.ts.
 */
import { supabase } from "../supabase.ts";
import { ToolError } from "../tools/util.ts";

export type ItemKind = "definition" | "theorem" | "method";
export type SubjectRole = "content" | "prerequisite";
export type DocumentKind = "lecture_notes" | "book" | "exam" | "exam_solutions" | "course_page" | "photos" | "other";

export interface ExamInfo {
	format?: string;
	total_points?: number;
	grade_limits?: string;
	aids?: string;
	notes?: string;
}
export interface RequiredProof {
	text: string;
	refs?: string;
}
export interface Subject {
	id: string;
	code: string;
	name: string | null;
	canvas_course_ids: number[];
	exam_dates: string[];
	exam_info: ExamInfo | null;
	learning_objectives: string | null;
	required_proofs: RequiredProof[] | null;
	created_at: string;
	updated_at: string;
}
export interface WeekRef {
	subject_id: string;
	week: number;
	dates: string | null;
	readings: string | null;
	exercise_refs: string | null;
}
export interface Topic {
	id: string;
	name: string;
	summary: string | null;
}
export interface Item {
	id: string;
	topic_id: string;
	name: string;
	kind: ItemKind;
	summary: string | null;
	aliases: string[];
}
export interface DocumentRow {
	id: string;
	subject_id: string;
	kind: DocumentKind;
	title: string;
	origin: "canvas" | "upload";
	canvas_course_id: number | null;
	canvas_file_id: number | null;
	canvas_updated_at: string | null;
	material_path: string | null;
	page_count: number | null;
	extracted_at: string | null;
	created_at: string;
}

/** Unwraps a Supabase result, throwing a readable error. */
export async function q<T>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>, what: string): Promise<T> {
	const { data, error } = await p;
	if (error) throw new Error(`Supabase (${what}): ${error.message}`);
	return data as T;
}

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
const norm = (s: string) => s.trim().toLowerCase();

// ---------- subjects ----------

export function normCode(code: string): string {
	return code.trim().toUpperCase();
}

export async function findSubject(code: string): Promise<Subject | undefined> {
	const rows = await q<Subject[]>(supabase.from("subjects").select("*").eq("code", normCode(code)), "subjects");
	return rows[0];
}

export async function getSubject(code: string): Promise<Subject> {
	const s = await findSubject(code);
	if (!s) throw new ToolError(`Unknown subject "${code}". Save it first with save_subject.`);
	return s;
}

export async function getSubjectById(id: string): Promise<Subject> {
	return q<Subject>(supabase.from("subjects").select("*").eq("id", id).single(), "subjects");
}

export async function listSubjects(): Promise<Subject[]> {
	return q<Subject[]>(supabase.from("subjects").select("*").order("code"), "subjects");
}

export async function weeklyReference(subjectId: string): Promise<WeekRef[]> {
	return q<WeekRef[]>(supabase.from("weekly_reference").select("*").eq("subject_id", subjectId).order("week"), "weekly_reference");
}

export async function weekItems(subjectId: string): Promise<{ week: number; item_id: string }[]> {
	return q(supabase.from("week_items").select("week, item_id").eq("subject_id", subjectId), "week_items");
}

// ---------- names (unique across topics AND items, case-insensitive) ----------

let nameCache: { topics: Topic[]; items: Item[] } | undefined;

/** All topics and items (the graph is small; cached until the next write). */
export async function loadGraph(): Promise<{ topics: Topic[]; items: Item[] }> {
	if (nameCache) return nameCache;
	const [topics, items] = await Promise.all([
		q<Topic[]>(supabase.from("topics").select("id, name, summary").order("name"), "topics"),
		q<Item[]>(supabase.from("items").select("id, topic_id, name, kind, summary, aliases").order("name"), "items"),
	]);
	nameCache = { topics, items };
	return nameCache;
}

export function invalidateGraphCache(): void {
	nameCache = undefined;
}

/** Throws if `name` is used by any topic or item (other than `exceptId`). */
export async function assertNameFree(name: string, exceptId?: string): Promise<void> {
	const { topics, items } = await loadGraph();
	const n = norm(name);
	const t = topics.find((x) => norm(x.name) === n && x.id !== exceptId);
	if (t) throw new ToolError(`The name "${name}" is already used by the topic "${t.name}" [${t.id}]. Names must be unique across topics and items.`);
	const i = items.find((x) => norm(x.name) === n && x.id !== exceptId);
	if (i) throw new ToolError(`The name "${name}" is already used by the item "${i.name}" [${i.id}]. Names must be unique across topics and items.`);
}

export function validName(name: string): string {
	const n = name.trim().replace(/\s+/g, " ");
	if (!n) throw new ToolError("Name must not be empty.");
	if (/[\\/:*?"<>|#^[\]]/.test(n)) throw new ToolError(`Name "${n}" contains a character not allowed in note names: \\ / : * ? " < > | # ^ [ ]`);
	if (n.length > 120) throw new ToolError("Name too long (max 120 characters).");
	return n;
}

// ---------- topics ----------

export async function resolveTopic(ref: string): Promise<Topic> {
	const { topics } = await loadGraph();
	const t = isUuid(ref) ? topics.find((x) => x.id === ref.trim()) : topics.find((x) => norm(x.name) === norm(ref));
	if (!t) throw new ToolError(`Unknown topic "${ref}". Use list_graph to see topics, or create_topic.`);
	return t;
}

export async function findTopicByName(name: string): Promise<Topic | undefined> {
	const { topics } = await loadGraph();
	return topics.find((x) => norm(x.name) === norm(name));
}

export async function insertTopic(name: string, summary: string | undefined): Promise<Topic> {
	const row = await q<Topic>(
		supabase.from("topics").insert({ name, summary: summary ?? null }).select("id, name, summary").single(),
		"insert topic",
	);
	invalidateGraphCache();
	return row;
}

// ---------- items ----------

export async function resolveItem(ref: string): Promise<Item> {
	const { items } = await loadGraph();
	const r = ref.trim();
	const it = isUuid(r)
		? items.find((x) => x.id === r)
		: (items.find((x) => norm(x.name) === norm(r)) ?? items.find((x) => x.aliases.some((a) => norm(a) === norm(r))));
	if (!it) throw new ToolError(`Unknown item "${ref}". Use list_graph to see items.`);
	return it;
}

export async function findItemByName(name: string): Promise<Item | undefined> {
	const { items } = await loadGraph();
	return items.find((x) => norm(x.name) === norm(name));
}

export async function insertItem(row: Omit<Item, "id">): Promise<Item> {
	const it = await q<Item>(
		supabase.from("items").insert(row).select("id, topic_id, name, kind, summary, aliases").single(),
		"insert item",
	);
	invalidateGraphCache();
	return it;
}

export async function updateItem(id: string, patch: Partial<Omit<Item, "id">>): Promise<void> {
	await q(supabase.from("items").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id), "update item");
	invalidateGraphCache();
}

// ---------- prerequisites ----------

export interface Edge {
	item_id: string;
	prerequisite_id: string;
}

export async function allEdges(): Promise<Edge[]> {
	return q<Edge[]>(supabase.from("item_prerequisites").select("item_id, prerequisite_id"), "item_prerequisites");
}

/** Path from `from` to `to` following "requires" edges (item → prerequisite), or undefined. */
export function findPath(edges: Edge[], from: string, to: string): string[] | undefined {
	const next = new Map<string, string[]>();
	for (const e of edges) next.set(e.item_id, [...(next.get(e.item_id) ?? []), e.prerequisite_id]);
	const prev = new Map<string, string>();
	const queue = [from];
	const seen = new Set([from]);
	while (queue.length) {
		const cur = queue.shift()!;
		if (cur === to) {
			const path = [to];
			let p = to;
			while (prev.has(p)) {
				p = prev.get(p)!;
				path.unshift(p);
			}
			return path;
		}
		for (const n of next.get(cur) ?? []) {
			if (!seen.has(n)) {
				seen.add(n);
				prev.set(n, cur);
				queue.push(n);
			}
		}
	}
	return undefined;
}

/** Throws (with the cycle spelled out) if item → prereq would close a cycle. */
export async function assertNoCycle(edges: Edge[], itemId: string, prereqId: string): Promise<void> {
	if (itemId === prereqId) throw new ToolError("An item cannot be its own prerequisite.");
	const path = findPath(edges, prereqId, itemId);
	if (!path) return;
	const { items } = await loadGraph();
	const name = (id: string) => items.find((i) => i.id === id)?.name ?? id;
	throw new ToolError(
		`Rejected: "${name(itemId)}" → "${name(prereqId)}" would create a cycle, because ${path.map(name).join(" → ")} already holds (A → B means A requires B). The prerequisite graph must stay acyclic.`,
	);
}

// ---------- documents ----------

export async function getDocument(id: string): Promise<DocumentRow> {
	if (!isUuid(id)) throw new ToolError(`Invalid document id "${id}".`);
	const rows = await q<DocumentRow[]>(supabase.from("documents").select("*").eq("id", id.trim()), "documents");
	if (!rows[0]) throw new ToolError(`Unknown document ${id}.`);
	return rows[0];
}

export async function listDocuments(subjectId: string): Promise<DocumentRow[]> {
	return q<DocumentRow[]>(supabase.from("documents").select("*").eq("subject_id", subjectId).order("created_at"), "documents");
}

/** Which pages of a document done import jobs have covered (across all imports). */
export interface Coverage {
	full: boolean;
	/** Merged, sorted page ranges [from, to] (1-based, inclusive). */
	ranges: [number, number][];
}

/**
 * Page coverage per document from done document jobs (as main or solutions document). Jobs finished
 * before the document's Canvas update time are ignored (they read an older version of the file).
 */
export async function documentCoverage(docs: DocumentRow[]): Promise<Map<string, Coverage>> {
	const out = new Map<string, Coverage>();
	if (docs.length === 0) return out;
	const ids = docs.map((d) => d.id);
	const jobs = await q<{ document_id: string | null; solutions_document_id: string | null; page_from: number | null; page_to: number | null; finished_at: string | null }[]>(
		supabase
			.from("jobs")
			.select("document_id, solutions_document_id, page_from, page_to, finished_at")
			.eq("kind", "document")
			.eq("status", "done")
			.or(`document_id.in.(${ids.join(",")}),solutions_document_id.in.(${ids.join(",")})`),
		"jobs",
	);
	for (const d of docs) {
		const since = d.canvas_updated_at ? new Date(d.canvas_updated_at).getTime() : 0;
		const relevant = jobs.filter((j) => (j.document_id === d.id || j.solutions_document_id === d.id) && new Date(j.finished_at ?? 0).getTime() >= since);
		const max = d.page_count ?? 0;
		let full = false;
		const raw: [number, number][] = [];
		for (const j of relevant) {
			// Solutions documents and range-less jobs cover the whole document.
			if (j.solutions_document_id === d.id || j.page_from === null || j.page_to === null) full = true;
			else raw.push([j.page_from, j.page_to]);
		}
		raw.sort((a, b) => a[0] - b[0]);
		const ranges: [number, number][] = [];
		for (const r of raw) {
			const last = ranges[ranges.length - 1];
			if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
			else ranges.push([r[0], r[1]]);
		}
		if (!full && max > 0 && ranges.length === 1 && ranges[0][0] <= 1 && ranges[0][1] >= max) full = true;
		out.set(d.id, { full, ranges: full ? [] : ranges });
	}
	return out;
}

// ---------- exam parts (reserved exams are never shown to the Quizzer/Teacher) ----------

export interface ExamPart {
	id: string;
	number: number;
	part: string | null;
	points: number | null;
	stem_sv: string | null;
	text_sv: string;
	answer_sv: string | null;
	solution_sv: string | null;
	exams: { id: string; label: string | null; date: string | null; reserved: boolean } | null;
}

/** Exam parts tagged with the items, excluding reserved exams. */
export async function unreservedExamParts(itemIds: string[]): Promise<{ item_id: string; part: ExamPart }[]> {
	if (itemIds.length === 0) return [];
	const rows = await q<{ item_id: string; exam_problems: ExamPart | null }[]>(
		supabase
			.from("problem_items")
			.select("item_id, exam_problems(id, number, part, points, stem_sv, text_sv, answer_sv, solution_sv, exams(id, label, date, reserved))")
			.in("item_id", itemIds) as any,
		"problem_items",
	);
	return rows
		.filter((r) => r.exam_problems && r.exam_problems.exams && !r.exam_problems.exams.reserved)
		.map((r) => ({ item_id: r.item_id, part: r.exam_problems! }));
}

/** "s. 1–40, 81–120" */
export function fmtRanges(ranges: [number, number][]): string {
	return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(", ");
}

export { isUuid };
