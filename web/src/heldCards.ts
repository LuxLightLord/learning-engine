/** Which cards' keys wait for the feedback (Archive/conversation-flow-plan.md, "the key waits for the feedback"). Pure; tested in heldCards.test.ts. */
import type { ChatItem } from "./useEngine.ts";

/**
 * Cards whose key is hidden until the feedback is done (Archive/conversation-flow-plan.md, "the key waits for the
 * feedback"), by chat item index (comma-joined ids, so the memoized items only re-render when theirs change). A card is
 * held from its result until a feedback box for its attempt has no waiting follow-up, a new card comes, a new turn
 * starts (user message, system line, divider), or the turn ends (not running). A waiting follow-up holds its card again.
 */
export function heldCards(items: ChatItem[], running: boolean): Map<number, string> {
	if (!running) return new Map();
	const held = new Map<string, number>();
	const cardOf = new Map<string, { id: string; index: number }>();
	items.forEach((it, index) => {
		if (it.role === "user" || it.role === "system" || it.role === "divider") {
			held.clear();
			return;
		}
		if (it.role !== "assistant") return;
		for (const p of it.parts) {
			if ((p.kind === "mcq" || p.kind === "exercise") && p.status === "done") {
				held.clear();
				held.set(p.id, index);
				if (p.attempt_id) cardOf.set(p.attempt_id, { id: p.id, index });
			} else if (p.kind === "written") held.clear();
			else if (p.kind === "feedback") {
				const card = cardOf.get(p.attempt_id);
				if (!card) continue;
				if (p.follow_up?.state === "waiting") held.set(card.id, card.index);
				else held.delete(card.id);
			}
		}
	});
	const out = new Map<number, string>();
	for (const [id, index] of held) out.set(index, [out.get(index), id].filter(Boolean).join(","));
	return out;
}
