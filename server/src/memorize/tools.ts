/**
 * Memorera tools (Plans/memorera.md §5.1).
 * CardMaker (chat + job): list_cards, get_card, create_card, edit_card, delete_card, queue_card_jobs.
 * CardMaker (chat): list_card_groups, manage_card_group, group_cards (Plans/card-groups.md).
 * Grader: start_card_grading, grade_card (a hand-in of a write card; the user confirms the rating on the card).
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getSubject, getSubjectById, type Item, isUuid, loadGraph, q, resolveItem, resolveTopic, type Subject } from "../graph/store.ts";
import { createGradingRun, getGradedProblem, getGradingRun, insertGradedProblem, recomputeRunTotals, updateGradedProblem, updateGradingRun } from "../grading/store.ts";
import { notifyQueueChanged } from "../jobs/signals.ts";
import { getJob } from "../jobs/store.ts";
import { difficultiesOf, type Level, LEVELS, localDate, masteryOf } from "../mastery/store.ts";
import { fmtLevel, levelLabel } from "../mastery/tools.ts";
import type { CardGradingData } from "../protocol.ts";
import { supabase } from "../supabase.ts";
import { type AnswerSpec, validateSpec } from "../sympy/checker.ts";
import { buildSpec, type SpecInput, specSchema } from "../teaching/tools.ts";
import type { ToolContext } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { type Algo, STATE } from "./scheduler.ts";
import {
	addToGroup,
	CARD_KINDS,
	type CardKind,
	type CardRow,
	type CheckPart,
	cardsOfGroups,
	cardsOfItems,
	createGroup,
	deleteCardRow,
	deleteGroup,
	findCard,
	findGroup,
	getCard,
	getSettings,
	groupCount,
	groupsOfCards,
	type GroupRow,
	insertCard,
	KIND_SV,
	ladderReference,
	listGroups,
	removeFromGroup,
	renameGroup,
	resetSchedule,
	resolveGroup,
	updateCard,
	validateCheck,
} from "./store.ts";

const clip = (s: string | null | undefined, max: number) => {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const fmtP = (n: number) => `${Math.round(n * 100) / 100}`;

/**
 * Card scope of a card job: items (null = the topic's items without cards) and kinds (null = all).
 * group_id: the job's new cards are added to this card group (Plans/card-groups.md G7).
 */
export interface CardScope {
	items: string[] | null;
	kinds: CardKind[] | null;
	group_id?: string | null;
}

/** Schedule status in the active scheduler (Plans/sm2-switch.md). */
function statusOf(c: CardRow, algo: Algo): string {
	if (algo === "sm2") {
		if (!c.sm2) return "new";
		if (c.sm2.reps > 0) return `learned (interval ${c.sm2.interval} d, ease ${c.sm2.ease.toFixed(2)}, ${c.sm2.reviews} reviews, ${c.sm2.lapses} lapses)`;
		return `in learning (${c.sm2.reviews} reviews)`;
	}
	if (!c.fsrs) return "new";
	if (c.fsrs.state === STATE.Review) return `learned (stability ${c.fsrs.stability.toFixed(1)} d, ${c.fsrs.reps} reviews, ${c.fsrs.lapses} lapses)`;
	return `in learning (${c.fsrs.reps} reviews)`;
}

function cardLine(c: CardRow, algo: Algo, itemName?: string, groups?: string[]): string {
	return [
		`- [${c.id}] ${KIND_SV[c.kind]} (${c.kind}) · pos ${c.position} · ${fmtP(c.points)} p${c.write ? " · write" : ""}${c.check_spec ? " · SymPy" : ""}${c.reference ? " · ref" : ""}${c.after_id ? ` · after [${c.after_id}]` : ""} · ${statusOf(c, algo)}${groups?.length ? ` · groups: ${groups.join(", ")}` : ""}`,
		`  ${itemName ? `${itemName}: ` : ""}${clip(c.prompt, 160)}`,
	].join("\n");
}

/** borrowed: the ladder proof card's reference shown when the card has none (get_card; Plans/memorera-references.md). */
function fullCard(c: CardRow, algo: Algo, borrowed?: { reference: string; from: string } | null): string {
	return [
		`Card [${c.id}] · ${KIND_SV[c.kind]} (${c.kind}) · position ${c.position} · ${fmtP(c.points)} p · write: ${c.write}${c.after_id ? ` · after [${c.after_id}]` : ""}`,
		`Source: ${c.source ?? "–"}`,
		`Schedule: ${statusOf(c, algo)}${c.paused_until ? ` · paused until ${c.paused_until}` : ""}`,
		"",
		"## Prompt",
		c.prompt,
		"",
		"## Answer",
		c.answer,
		...(c.reference
			? ["", "## Reference", c.reference]
			: borrowed
				? ["", `## Reference (borrowed from the proof card [${borrowed.from}]; edit that card to change it)`, borrowed.reference]
				: []),
		...(c.check_spec?.parts?.length
			? ["", "## SymPy check", ...c.check_spec.parts.map((p) => `- ${p.label ?? "(no label)"}: ${p.answer_type} ${JSON.stringify(p.spec)} · expected ${p.expected}`)]
			: []),
	].join("\n");
}

// ---------- shared validation ----------

const REFERENCE_DESC =
	"The course's own version, with its location: the definition / theorem (+ proof) / formula / method text from the sources. Leave empty on ladder statement / proof_steps cards (they show the proof card's reference).";

const checkSchema = Type.Object(
	{
		parts: Type.Array(
			Type.Object({
				label: Type.Optional(Type.String({ description: "Short label before the field; required when there are 2+ parts" })),
				answer_type: stringEnum(["expression", "ode", "tuple", "set", "limit", "interval"] as const),
				spec: specSchema,
				expected: Type.String({ description: "A correct answer in calculator syntax (e.g. n*x^(n-1)); the checker must accept it" }),
			}),
			{ minItems: 1, maxItems: 6 },
		),
	},
	{ description: "SymPy check: only when the answer is one expression (or a few labelled ones) the checker can compare. Leave out for self-graded cards." },
);

type CheckInput = { parts: { label?: string; answer_type: CheckPart["answer_type"]; spec: SpecInput; expected: string }[] };

async function buildCheck(input: CheckInput): Promise<{ parts: CheckPart[] }> {
	const multi = input.parts.length > 1;
	const parts: CheckPart[] = [];
	for (const [i, p] of input.parts.entries()) {
		const label = p.label?.trim() || null;
		if (multi && !label) throw new ToolError(`check part ${i + 1} needs a label (2+ parts).`);
		let spec: AnswerSpec;
		try {
			spec = buildSpec(p.spec);
		} catch (err) {
			throw new ToolError(`check part ${i + 1}: ${(err as Error).message}`);
		}
		if (spec.type === "text") throw new ToolError("check parts can't be of type text (leave check out: the card is self-graded).");
		if (spec.type !== p.answer_type) throw new ToolError(`check part ${i + 1}: answer_type ${p.answer_type} but spec.type ${spec.type}.`);
		const v = await validateSpec(spec);
		if ("error" in v) throw new ToolError(`check part ${i + 1}: the spec doesn't parse: ${v.error}`);
		if (!p.expected.trim()) throw new ToolError(`check part ${i + 1}: expected must not be empty.`);
		parts.push({ label: multi ? label : null, answer_type: p.answer_type, spec, expected: p.expected.trim() });
	}
	const err = await validateCheck(parts);
	if (err) throw new ToolError(`The card's SymPy check rejects its own expected answer. ${err} Fix the spec or expected (or leave check out).`);
	return { parts };
}

/** In a card job: the item and kind must be in the job's scope. Returns the job id and the scope's group (if any). */
async function assertInJobScope(ctx: ToolContext, item: Item, kind: CardKind): Promise<{ jobId: string | null; groupId: string | null }> {
	if (!ctx.jobId) return { jobId: null, groupId: null };
	const job = (await getJob(ctx.jobId)) as Awaited<ReturnType<typeof getJob>> & { topic_id: string | null; card_scope: CardScope | null };
	if ((job.kind as string) !== "cards") throw new ToolError("create_card in a job only works in card jobs.");
	if (job.topic_id && item.topic_id !== job.topic_id) throw new ToolError(`Item ${item.name} is not in this job's topic.`);
	const scope = job.card_scope;
	if (scope?.items && !scope.items.includes(item.id)) throw new ToolError(`Item ${item.name} is not in this job's scope.`);
	if (scope?.kinds && !scope.kinds.includes(kind)) throw new ToolError(`Card kind ${kind} is not in this job's scope (${scope.kinds.join(", ")}).`);
	return { jobId: job.id, groupId: scope?.group_id ?? null };
}

async function resolveAfter(ref: string | undefined | null, selfId?: string): Promise<string | null> {
	if (!ref) return null;
	const after = await getCard(ref);
	if (after.id === selfId) throw new ToolError("A card can't come after itself.");
	// No cycles in the ladder.
	let cur: string | null = after.after_id;
	for (let i = 0; cur && i < 50; i++) {
		if (cur === selfId) throw new ToolError("That would make the ladder circular.");
		cur = (await getCard(cur)).after_id;
	}
	return after.id;
}

const kindSchema = stringEnum(CARD_KINDS, {
	description: "definition | statement (theorem statement) | proof_steps (core idea + key steps) | proof (whole proof, write: true) | formula | method",
});

/** Group names per card id (sorted). */
async function groupNames(cardIds: string[]): Promise<Map<string, string[]>> {
	const [byCard, groups] = await Promise.all([groupsOfCards(cardIds), listGroups()]);
	const name = new Map(groups.map((g) => [g.id, g.name]));
	return new Map([...byCard.entries()].map(([c, gs]) => [c, gs.map((g) => name.get(g) ?? g).sort((a, b) => a.localeCompare(b, "sv"))]));
}

// ---------- CardMaker tools ----------

export const listCards = defineTool({
	name: "list_cards",
	label: "List cards",
	description:
		"List the Memorera cards of an item, a topic or a subject (its course content items), with id, kind, position, points, write/SymPy, ref (has its own reference), ladder link (after), schedule status and card groups. Give at most one of item, topic, subject. group (name or id): only the cards of that card group; alone it lists the whole group (any course), with item/topic/subject only the group's cards there.",
	parameters: Type.Object({
		item: Type.Optional(Type.String({ description: "Item id or name" })),
		topic: Type.Optional(Type.String({ description: "Topic id or name" })),
		subject: Type.Optional(Type.String({ description: "Course code (its content items)" })),
		group: Type.Optional(Type.String({ description: "Card group name or id" })),
	}),
	async execute(_id, p) {
		const n = [p.item, p.topic, p.subject].filter(Boolean).length;
		if (n > 1 || (n === 0 && !p.group)) throw new ToolError("Give exactly one of item, topic, subject (optionally with group), or group alone.");
		const { items } = await loadGraph();
		const group = p.group ? await resolveGroup(p.group) : undefined;
		const inGroup = group ? await cardsOfGroups([group.id]) : undefined;
		let itemIds: string[];
		let head: string;
		if (n === 0) {
			const gc = (await Promise.all([...inGroup!].map((id) => findCard(id)))).filter((c): c is CardRow => !!c);
			itemIds = [...new Set(gc.map((c) => c.item_id))];
			head = `Cards of group ${group!.name}`;
		} else if (p.item) {
			const it = await resolveItem(p.item);
			itemIds = [it.id];
			head = `Cards of item ${it.name}`;
		} else if (p.topic) {
			const t = await resolveTopic(p.topic);
			itemIds = items.filter((i) => i.topic_id === t.id).map((i) => i.id);
			head = `Cards of topic ${t.name}`;
		} else {
			const s = await getSubject(p.subject!);
			const rows = await q<{ item_id: string }[]>(supabase.from("subject_items").select("item_id").eq("subject_id", s.id).eq("role", "content"), "subject_items");
			itemIds = rows.map((r) => r.item_id);
			head = `Cards of ${s.code} (content items)`;
		}
		if (group && n > 0) head += ` in group ${group.name}`;
		const cards = (await cardsOfItems(itemIds)).filter((c) => !inGroup || inGroup.has(c.id));
		const groupsOf = await groupNames(cards.map((c) => c.id));
		const algo = (await getSettings()).scheduler;
		const name = (id: string) => items.find((i) => i.id === id)?.name ?? id;
		const out = [`${head}: ${cards.length} cards.`];
		const byItem = new Map<string, CardRow[]>();
		for (const c of cards) byItem.set(c.item_id, [...(byItem.get(c.item_id) ?? []), c]);
		for (const id of itemIds) {
			const cs = byItem.get(id);
			if (!cs?.length) continue;
			out.push("", `## ${name(id)} [${id}]`, ...cs.map((c) => cardLine(c, algo, undefined, groupsOf.get(c.id))));
		}
		if (!p.item && !group && itemIds.length) {
			const without = itemIds.filter((id) => !byItem.has(id));
			if (without.length) out.push("", `Items without cards (${without.length}): ${without.map(name).join(", ")}`);
		}
		return ok(out.join("\n"));
	},
});

export const getCardTool = defineTool({
	name: "get_card",
	label: "Get card",
	description: "One Memorera card in full: prompt, answer, reference, source, SymPy check, ladder link, schedule, its item, its card groups, and earlier gradings of hand-ins.",
	parameters: Type.Object({ card_id: Type.String() }),
	async execute(_id, p) {
		const c = await getCard(p.card_id);
		const item = await resolveItem(c.item_id);
		const [reviews, graded, groups, borrowed] = await Promise.all([
			q<{ id: string }[]>(supabase.from("card_reviews").select("id").eq("card_id", c.id), "card_reviews"),
			q<{ id: string; points: number; max_points: number; graded_at: string }[]>(
				supabase.from("graded_problems").select("id, points, max_points, graded_at").eq("card_id", c.id).order("graded_at"),
				"graded_problems",
			),
			groupNames([c.id]),
			c.reference ? null : ladderReference(c),
		]);
		const algo = (await getSettings()).scheduler;
		return ok(
			[
				fullCard(c, algo, borrowed),
				"",
				`Item: ${item.name} [${item.id}] (${item.kind})`,
				`Groups: ${groups.get(c.id)?.join(", ") || "–"}`,
				`Reviews: ${reviews.length}; graded hand-ins: ${graded.length ? graded.map((g) => `${fmtP(Number(g.points))}/${fmtP(Number(g.max_points))} p (${localDate(g.graded_at)})`).join(", ") : "–"}`,
			].join("\n"),
		);
	},
});

function buildCreateCard(ctx: ToolContext) {
	const base = {
		item_id: Type.String({ description: "Item id or name" }),
		kind: kindSchema,
		prompt: Type.String({ description: "Swedish, Markdown + LaTeX" }),
		answer: Type.String({ description: "Swedish, Markdown + LaTeX: exactly what a grader expects" }),
		reference: Type.Optional(Type.String({ description: REFERENCE_DESC })),
		source: Type.Optional(Type.String({ description: 'Course reference, e.g. "PB1 Sats 9.3"' })),
		check: Type.Optional(checkSchema),
		write: Type.Boolean({ description: "Written on paper (whole proofs, long definitions); a hand-in to the Grader is possible" }),
		after: Type.Optional(Type.String({ description: "Card id this card builds on (ladder)" })),
		position: Type.Integer({ minimum: 0, description: "Order within the item (ladder order)" }),
		points: Type.Number({ exclusiveMinimum: 0, description: "Definition/statement/steps/method 2, whole proof 6, long written definition 3, formula 1" }),
	};
	// In the chat: optional groups. In a job: no parameter (the scope's group is applied automatically).
	const chatParams = Type.Object({
		...base,
		groups: Type.Optional(Type.Array(Type.String(), { description: "Card groups (names or ids; each must exist) to put the new card in" })),
	});
	const parameters = ctx.jobId ? (Type.Object(base) as unknown as typeof chatParams) : chatParams;
	return defineTool({
		name: "create_card",
		label: "Create card",
		description:
			"Create one Memorera card for a course item, by the card rules. after = the card id this card builds on (the ladder: statement → proof_steps → proof; it is introduced only once that card is learned). A SymPy check is validated: the checker must accept your expected answer, else the card is rejected. Returns the card id.",
		parameters,
		async execute(_id, p) {
			const item = await resolveItem(p.item_id);
			const { jobId, groupId } = await assertInJobScope(ctx, item, p.kind);
			const groupRefs = ctx.jobId ? [] : (p.groups ?? []);
			const groups: GroupRow[] = [];
			for (const ref of groupRefs) {
				const g = await resolveGroup(ref);
				if (!groups.some((x) => x.id === g.id)) groups.push(g);
			}
			if (!p.prompt.trim() || !p.answer.trim()) throw new ToolError("prompt and answer must not be empty.");
			if (!(p.points > 0)) throw new ToolError("points must be > 0.");
			if (p.check && p.write) throw new ToolError("A write card is not SymPy-checked: leave out check (or set write false).");
			const check = p.check ? await buildCheck(p.check as CheckInput) : null;
			const after = await resolveAfter(p.after);
			const card = await insertCard({
				item_id: item.id,
				kind: p.kind,
				prompt: p.prompt.trim(),
				answer: p.answer.trim(),
				reference: p.reference?.trim() || null,
				source: p.source?.trim() || null,
				check_spec: check,
				write: p.write,
				after_id: after,
				position: p.position,
				points: p.points,
				job_id: jobId,
			});
			// The job scope's group (G7); skipped if the group was deleted meanwhile.
			if (groupId) {
				const g = await findGroup(groupId);
				if (g && !groups.some((x) => x.id === g.id)) groups.push(g);
			}
			for (const g of groups) await addToGroup(g.id, [card.id]);
			return ok(
				`Created card [${card.id}] · ${item.name} · ${KIND_SV[card.kind]} · ${fmtP(card.points)} p${card.check_spec ? " · SymPy check OK" : ""}${after ? ` · after [${after}]` : ""}${groups.length ? ` · groups: ${groups.map((g) => g.name).join(", ")}` : ""}.`,
			);
		},
	});
}

export const editCard = defineTool({
	name: "edit_card",
	label: "Edit card",
	description:
		"Edit a Memorera card (only the given fields change). reset_schedule: true when the content of the answer changed (the user learned something else; the card becomes new again), false for wording, typos or formatting (the schedule is kept). check: null removes the SymPy check.",
	parameters: Type.Object({
		card_id: Type.String(),
		reset_schedule: Type.Boolean(),
		kind: Type.Optional(kindSchema),
		prompt: Type.Optional(Type.String()),
		answer: Type.Optional(Type.String()),
		reference: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: REFERENCE_DESC })),
		source: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		check: Type.Optional(Type.Union([checkSchema, Type.Null()])),
		write: Type.Optional(Type.Boolean()),
		after: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "Card id this card builds on; null = no ladder link" })),
		position: Type.Optional(Type.Integer({ minimum: 0 })),
		points: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	}),
	async execute(_id, p) {
		const c = await getCard(p.card_id);
		const patch: Partial<CardRow> = {};
		if (p.kind !== undefined) patch.kind = p.kind;
		if (p.prompt !== undefined) {
			if (!p.prompt.trim()) throw new ToolError("prompt must not be empty.");
			patch.prompt = p.prompt.trim();
		}
		if (p.answer !== undefined) {
			if (!p.answer.trim()) throw new ToolError("answer must not be empty.");
			patch.answer = p.answer.trim();
		}
		if (p.reference !== undefined) patch.reference = p.reference?.trim() || null;
		if (p.source !== undefined) patch.source = p.source?.trim() || null;
		if (p.write !== undefined) patch.write = p.write;
		if (p.position !== undefined) patch.position = p.position;
		if (p.points !== undefined) {
			if (!(p.points > 0)) throw new ToolError("points must be > 0.");
			patch.points = p.points;
		}
		if (p.check !== undefined) patch.check_spec = p.check === null ? null : await buildCheck(p.check as CheckInput);
		if ((patch.write ?? c.write) && (patch.check_spec !== undefined ? patch.check_spec : c.check_spec)) throw new ToolError("A write card is not SymPy-checked: remove check (check: null) or set write false.");
		if (p.after !== undefined) patch.after_id = await resolveAfter(p.after, c.id);
		if (Object.keys(patch).length === 0 && !p.reset_schedule) throw new ToolError("Nothing to change.");
		if (Object.keys(patch).length) await updateCard(c.id, patch);
		if (p.reset_schedule) await resetSchedule(c.id);
		return ok(`Updated card [${c.id}]${Object.keys(patch).length ? ` (${Object.keys(patch).join(", ")})` : ""}. Schedule ${p.reset_schedule ? "RESET: the card is new again" : "kept"}.`);
	},
});

export const deleteCard = defineTool({
	name: "delete_card",
	label: "Delete card",
	description: "Delete a Memorera card and its review log. Cards that came after it in a ladder lose their link (they are no longer locked behind it).",
	parameters: Type.Object({ card_id: Type.String() }),
	async execute(_id, p) {
		const c = await getCard(p.card_id);
		const next = await q<{ id: string }[]>(supabase.from("cards").select("id").eq("after_id", c.id), "cards");
		await deleteCardRow(c.id);
		return ok(`Deleted card [${c.id}] (${KIND_SV[c.kind]}: ${clip(c.prompt, 80)}).${next.length ? ` Unlinked: ${next.map((n) => `[${n.id}]`).join(", ")} (relink them with edit_card after: … if a replacement card exists).` : ""}`);
	},
});

/** Course items of a subject: role per item (+ proof_required). */
async function subjectLinks(s: Subject): Promise<Map<string, { role: string; proof_required: boolean }>> {
	const rows = await q<{ item_id: string; role: string; proof_required: boolean }[]>(
		supabase.from("subject_items").select("item_id, role, proof_required").eq("subject_id", s.id),
		"subject_items",
	);
	return new Map(rows.map((r) => [r.item_id, { role: r.role, proof_required: r.proof_required }]));
}

export const queueCardJobs = defineTool({
	name: "queue_card_jobs",
	label: "Queue card jobs",
	description:
		"Queue background CardMaker jobs for a course (a card batch in the jobs panel): one job per affected topic. Without items: each job covers the topic's course content items that have no cards (or, with kinds, no cards of those kinds). With items (ids or names, any item linked to the course): only those items. kinds: only these card kinds (e.g. [statement, proof_steps, proof] = only the proof ladders). topics: limit to these topics. group: a card group name (created if missing); every card the jobs create goes into it, and with items, the items' existing cards of the requested kinds are added to it right away. The user starts the queue with Start in the jobs panel.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code" }),
		topics: Type.Optional(Type.Array(Type.String(), { description: "Topic ids or names" })),
		items: Type.Optional(Type.Array(Type.String(), { description: "Item ids or names" })),
		kinds: Type.Optional(Type.Array(kindSchema)),
		group: Type.Optional(Type.String({ description: "Card group name (created if missing) for the new cards" })),
	}),
	async execute(_id, p) {
		if (p.group !== undefined && !p.group.trim()) throw new ToolError("group must not be empty.");
		const s = await getSubject(p.subject);
		const links = await subjectLinks(s);
		const { items: all, topics: allTopics } = await loadGraph();
		const topicFilter = p.topics?.length ? new Set(await Promise.all(p.topics.map(async (t) => (await resolveTopic(t)).id))) : null;
		const kinds = p.kinds?.length ? ([...new Set(p.kinds)] as CardKind[]) : null;
		let chosen: Item[];
		if (p.items?.length) {
			chosen = [];
			for (const ref of p.items) {
				const it = await resolveItem(ref);
				if (!links.has(it.id)) throw new ToolError(`Item ${it.name} is not linked to ${s.code}.`);
				if (!chosen.some((x) => x.id === it.id)) chosen.push(it);
			}
			if (topicFilter) chosen = chosen.filter((i) => topicFilter.has(i.topic_id));
		} else {
			const content = all.filter((i) => links.get(i.id)?.role === "content" && (!topicFilter || topicFilter.has(i.topic_id)));
			const existing = await cardsOfItems(content.map((i) => i.id));
			chosen = content.filter((i) => !existing.some((c) => c.item_id === i.id && (!kinds || kinds.includes(c.kind))));
		}
		if (chosen.length === 0) return ok("Nothing to do: no items in scope (all already have cards of those kinds, or the filter matched nothing). No jobs queued.");
		let group: GroupRow | undefined;
		let groupNote = "";
		if (p.group) {
			const found = await findGroup(p.group);
			group = found ?? (await createGroup(p.group));
			let added = 0;
			if (p.items?.length) {
				const existing = (await cardsOfItems(chosen.map((i) => i.id))).filter((c) => !kinds || kinds.includes(c.kind));
				added = await addToGroup(
					group.id,
					existing.map((c) => c.id),
				);
			}
			groupNote = `\nNew cards go into the card group "${group.name}"${found ? "" : " (created)"}.${added ? ` ${added} existing matching cards were added to it now.` : ""} The group has ${await groupCount(group.id)} cards.`;
		}
		const byTopic = new Map<string, Item[]>();
		for (const it of chosen) byTopic.set(it.topic_id, [...(byTopic.get(it.topic_id) ?? []), it]);
		const imp = await q<{ id: string }>(supabase.from("imports").insert({ subject_id: s.id, kind: "cards" }).select("id").single(), "imports");
		const lines: string[] = [];
		for (const [topicId, its] of byTopic) {
			const scope: CardScope = { items: p.items?.length ? its.map((i) => i.id) : null, kinds, ...(group ? { group_id: group.id } : {}) };
			await q(supabase.from("jobs").insert({ import_id: imp.id, kind: "cards", topic_id: topicId, card_scope: scope }), "jobs");
			lines.push(`- ${allTopics.find((t) => t.id === topicId)?.name ?? topicId}: ${its.length} items`);
		}
		notifyQueueChanged();
		return ok(
			`Queued card batch [${imp.id}] for ${s.code}: ${byTopic.size} jobs (${chosen.length} items${kinds ? `, kinds ${kinds.join(", ")}` : ""}).\n${lines.join("\n")}${groupNote}\nThe user starts the queue with Start in the jobs panel.`,
		);
	},
});

// ---------- card groups (Plans/card-groups.md, chat only) ----------

export const listCardGroups = defineTool({
	name: "list_card_groups",
	label: "List card groups",
	description: "List the Memorera card groups (named sets of cards the user can tick in the filter; global, any course): name, id and card count.",
	parameters: Type.Object({}),
	async execute() {
		const groups = await listGroups();
		if (groups.length === 0) return ok("No card groups yet.");
		return ok([`${groups.length} card groups:`, ...groups.map((g) => `- ${g.name} [${g.id}] · ${g.cards} cards`)].join("\n"));
	},
});

export const manageCardGroup = defineTool({
	name: "manage_card_group",
	label: "Manage card group",
	description:
		"Create, rename or delete a Memorera card group. create: group = the new name (names are unique, case-insensitive). rename: group = name or id, new_name required. delete: removes the group only, never its cards (ask the user first).",
	parameters: Type.Object({
		action: stringEnum(["create", "rename", "delete"] as const),
		group: Type.String({ description: "create: the new name; rename/delete: the group's name or id" }),
		new_name: Type.Optional(Type.String({ description: "rename: the new name" })),
	}),
	async execute(_id, p) {
		if (p.action === "create") {
			const g = await createGroup(p.group);
			return ok(`Created card group "${g.name}" [${g.id}] (0 cards).`);
		}
		if (p.action === "rename") {
			if (!p.new_name?.trim()) throw new ToolError("rename needs new_name.");
			const old = await resolveGroup(p.group);
			const g = await renameGroup(old.id, p.new_name);
			return ok(`Renamed card group "${old.name}" to "${g.name}" [${g.id}].`);
		}
		const old = await resolveGroup(p.group);
		const n = await groupCount(old.id);
		await deleteGroup(old.id);
		return ok(`Deleted card group "${old.name}" (it had ${n} cards; the cards are kept).`);
	},
});

export const groupCards = defineTool({
	name: "group_cards",
	label: "Group cards",
	description: "Add cards to and/or remove cards from a Memorera card group (by card id). Returns the group's new card count.",
	parameters: Type.Object({
		group: Type.String({ description: "Group name or id" }),
		add: Type.Optional(Type.Array(Type.String(), { description: "Card ids to add" })),
		remove: Type.Optional(Type.Array(Type.String(), { description: "Card ids to remove" })),
	}),
	async execute(_id, p) {
		const g = await resolveGroup(p.group);
		if (!p.add?.length && !p.remove?.length) throw new ToolError("Give add and/or remove.");
		for (const id of [...(p.add ?? []), ...(p.remove ?? [])]) {
			if (!isUuid(id) || !(await findCard(id))) throw new ToolError(`Unknown card ${id}.`);
		}
		const added = await addToGroup(g.id, p.add ?? []);
		const removed = await removeFromGroup(g.id, p.remove ?? []);
		return ok(`Card group "${g.name}": ${added} added, ${removed} removed. It now has ${await groupCount(g.id)} cards.`);
	},
});

// ---------- Grader: card hand-ins ----------

/** The subject of a card's item: the first course that has it as content, else any linked course. */
async function cardSubject(itemId: string): Promise<Subject> {
	const rows = await q<{ subject_id: string; role: string }[]>(supabase.from("subject_items").select("subject_id, role").eq("item_id", itemId), "subject_items");
	const pick = rows.find((r) => r.role === "content") ?? rows[0];
	if (!pick) throw new ToolError("The card's item is not linked to any course.");
	return getSubjectById(pick.subject_id);
}

export const startCardGrading = defineTool({
	name: "start_card_grading",
	label: "Start card grading",
	description:
		'Start grading a Memorera hand-in (start line "Kort: <item> – <prompt> [<card id>]" with photos). Opens a grading run (kind card) and returns its id, the card (prompt, answer, reference, points), the item with its levels and open difficulties, and the EARLIER gradings of this card (transcription excerpt, points, feedback). Next: grade with grade_card.',
	parameters: Type.Object({ card_id: Type.String() }),
	async execute(_id, p) {
		const c = await getCard(p.card_id);
		const item = await resolveItem(c.item_id);
		const subject = await cardSubject(item.id);
		const run = await createGradingRun({ subject_id: subject.id, kind: "card", status: "active" });
		const [mastery, diffs, earlier] = await Promise.all([
			masteryOf([item.id]),
			difficultiesOf([item.id], true),
			q<{ id: string; transcription: string | null; points: number; max_points: number; feedback: string | null; graded_at: string }[]>(
				supabase.from("graded_problems").select("id, transcription, points, max_points, feedback, graded_at").eq("card_id", c.id).order("graded_at"),
				"graded_problems",
			),
		]);
		const row = (l: Level) => mastery.find((m) => m.level === l);
		const out = [
			`Grading run [${run.id}] · card hand-in · ${subject.code}`,
			"",
			fullCard(c, (await getSettings()).scheduler),
			"",
			`## Item: ${item.name} [${item.id}] (${item.kind})`,
			...LEVELS.map((l) => `Level ${levelLabel(l)}: ${fmtLevel(row(l))}`),
			`Open difficulties: ${diffs.length ? diffs.map((d) => `[${d.id}] ${d.text} (${localDate(d.created_at)})`).join("; ") : "–"}`,
			"",
			`## Earlier gradings of this card (${earlier.length})`,
			...(earlier.length
				? earlier.map((g) => `- ${localDate(g.graded_at)} [${g.id}]: ${fmtP(Number(g.points))}/${fmtP(Number(g.max_points))} p. ${g.feedback ?? ""}\n  Transcription (excerpt): ${clip(g.transcription, 400) || "–"}`)
				: ["(none)"]),
			"",
			`Next: grade the photos with grade_card("${run.id}", card_id "${c.id}", …), out of ${fmtP(c.points)} p.`,
		];
		return ok(out.join("\n"));
	},
});

export const gradeCard = defineTool({
	name: "grade_card",
	label: "Grade card",
	description:
		"Store the grading of a Memorera hand-in and show the result card; the card on the page highlights proposed_rating and unlocks the grade buttons (the user presses the rating). points: your estimate out of the card's points. comment: verdict first (as for proofs), then the gaps, citing the exact line. regrade_of = a graded problem id of this run (after an objection): overwrites it and updates the proposal. Returns the graded problem id (use it as attempt_ids in set_mastery).",
	parameters: Type.Object({
		run_id: Type.String({ description: "The card grading run (start_card_grading)" }),
		card_id: Type.String(),
		transcription: Type.String({ description: "Faithful Markdown/LaTeX transcription of the work, as written (mistakes included)" }),
		points: Type.Number({ minimum: 0 }),
		comment: Type.String({ description: "Swedish Markdown: bold verdict first, then what is missing or wrong, citing exact lines; the corrected piece when wrong" }),
		unclear: Type.Array(Type.String(), { description: 'Unclear readings, e.g. "rad 3: läste som $e^{-x}$ ?"; [] when none' }),
		proposed_rating: Type.Integer({ minimum: 1, maximum: 4, description: "1 Igen (substantial errors/gaps), 2 Svårt (largely right, several flaws), 3 Bra (complete, cosmetic flaws at most), 4 Lätt (flawless)" }),
		regrade_of: Type.Optional(Type.String()),
	}),
	async execute(_id, p) {
		const run = await getGradingRun(p.run_id);
		if (run.kind !== "card") throw new ToolError("grade_card is only for card grading runs (start_card_grading).");
		const c = await getCard(p.card_id);
		const item = await resolveItem(c.item_id);
		if (!p.transcription.trim()) throw new ToolError("transcription must not be empty.");
		if (!p.comment.trim()) throw new ToolError("comment must not be empty.");
		if (!(p.points >= 0 && p.points <= c.points)) throw new ToolError(`points must be 0–${fmtP(c.points)} (the card's points).`);
		const unclear = p.unclear.map((u) => u.trim()).filter(Boolean);
		const row = {
			grading_run_id: run.id,
			exam_id: null,
			problem_number: null,
			problem_text: c.prompt,
			solution: c.answer,
			generated: false,
			item_ids: [item.id],
			transcription: p.transcription.trim(),
			parts: [{ part: null, max_points: c.points, points: p.points, comment: p.comment.trim() }],
			points: p.points,
			max_points: c.points,
			feedback: p.comment.trim(),
			unclear,
			card_id: c.id,
		};
		let gradedId: string;
		if (p.regrade_of) {
			const old = await getGradedProblem(p.regrade_of);
			if (old.grading_run_id !== run.id) throw new ToolError(`Graded problem ${old.id} belongs to another run.`);
			gradedId = (await updateGradedProblem(old.id, { ...row, regraded_at: new Date().toISOString() } as never)).id;
		} else {
			const dup = await q<{ id: string }[]>(supabase.from("graded_problems").select("id").eq("grading_run_id", run.id).eq("card_id", c.id), "graded_problems");
			if (dup[0]) throw new ToolError(`This hand-in is already graded [${dup[0].id}]. To change it, call grade_card with regrade_of "${dup[0].id}".`);
			gradedId = (await insertGradedProblem(row as never)).id;
		}
		await recomputeRunTotals(run.id);
		await updateGradingRun(run.id, { status: "finished", finished_at: new Date().toISOString() });
		const details: CardGradingData = {
			graded_id: gradedId,
			run_id: run.id,
			kind: "card",
			title: `Kort: ${item.name}`,
			points: p.points,
			max_points: c.points,
			parts: [],
			feedback: p.comment.trim(),
			unclear,
			transcription: p.transcription.trim(),
			solution: c.reference ?? c.answer,
			generated: false,
			items: [item.name],
			regraded: !!p.regrade_of,
			card_id: c.id,
			proposed_rating: p.proposed_rating as 1 | 2 | 3 | 4,
			verdict: clip(p.comment.split("\n")[0], 200),
		};
		return ok(
			`${p.regrade_of ? "Regraded" : "Graded"} [${gradedId}] · ${item.name}: ${fmtP(p.points)}/${fmtP(c.points)} p, proposed rating ${p.proposed_rating}. The card shows it; don't repeat it. Set mastery / difficulties now (attempt_ids = this graded problem id) when the evidence is clear.`,
			details,
		);
	},
});

export const MEMORIZE_TOOLS = [listCards, getCardTool, editCard, deleteCard, queueCardJobs, listCardGroups, manageCardGroup, groupCards, startCardGrading, gradeCard];
export const MEMORIZE_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [["create_card", buildCreateCard]];

/** Re-run of a card job: its own never-reviewed cards are replaced (cards already studied are kept). */
export async function clearJobCards(jobId: string): Promise<void> {
	if (!isUuid(jobId)) return;
	await q(supabase.from("cards").delete().eq("job_id", jobId).is("fsrs", null).is("sm2", null), "cards");
}
