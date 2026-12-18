/**
 * Saved card state (Archive/card-restore.md §A): per chat the server-side state of its open cards (ask_mcq,
 * ask_exercise, ask_written, and give_feedback's waiting follow-up), so a card can be shown again and finished after a restart or reload.
 * File: .sessions/chats/<chatId>.cards.json = { [cardId]: SavedCard }. Contains the keys: server-only.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config.ts";

const CHATS_DIR = path.join(config.sessionsDir, "chats");
const validId = (id: string) => /^[0-9a-f-]{36}$/i.test(id);
const cardsPath = (chatId: string) => path.join(CHATS_DIR, `${chatId}.cards.json`);

/** The chat card kinds (not the Memorera card kinds in protocol.ts). */
export type CardKind = "mcq" | "exercise" | "written" | "follow_up";
/** give_feedback: a waiting follow-up question (Archive/conversation-flow-plan.md 1.2). */
export type CardTool = "ask_mcq" | "ask_exercise" | "ask_written" | "give_feedback";

export interface SavedCard {
	/** = tool call id */
	id: string;
	tool: CardTool;
	kind: CardKind;
	/** pi session file the call lives in */
	session_file: string;
	/** Tool-specific finish state (contains the key: server-only). */
	state: unknown;
	/** ISO, when the card was first shown */
	asked_at: string;
}

type CardFile = Record<string, SavedCard>;

/** The chat's saved cards; a missing or broken file is {} (= no restore). */
function readCards(chatId: string): CardFile {
	if (!validId(chatId)) return {};
	try {
		const data = JSON.parse(readFileSync(cardsPath(chatId), "utf8")) as unknown;
		return data && typeof data === "object" && !Array.isArray(data) ? (data as CardFile) : {};
	} catch {
		return {};
	}
}

/** Atomic write (temp file + rename); an empty set removes the file. */
function writeCards(chatId: string, cards: CardFile): void {
	if (!validId(chatId)) return;
	const file = cardsPath(chatId);
	if (Object.keys(cards).length === 0) {
		rmSync(file, { force: true });
		return;
	}
	if (!existsSync(CHATS_DIR)) mkdirSync(CHATS_DIR, { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(cards));
	renameSync(tmp, file);
}

export function saveCard(chatId: string, c: SavedCard): void {
	const cards = readCards(chatId);
	cards[c.id] = c;
	writeCards(chatId, cards);
}

export function getCard(chatId: string, id: string): SavedCard | undefined {
	return readCards(chatId)[id];
}

export function deleteCard(chatId: string, id: string): void {
	const cards = readCards(chatId);
	if (!(id in cards)) return;
	delete cards[id];
	writeCards(chatId, cards);
}

export function listCards(chatId: string): SavedCard[] {
	return Object.values(readCards(chatId));
}

/** Ids of the chats that have saved cards (a card file); the header counter's "väntar" for chats not open (R11). */
export function chatsWithCards(): string[] {
	if (!existsSync(CHATS_DIR)) return [];
	const suffix = ".cards.json";
	return readdirSync(CHATS_DIR)
		.filter((f) => f.endsWith(suffix))
		.map((f) => f.slice(0, -suffix.length))
		.filter((id) => validId(id) && Object.keys(readCards(id)).length > 0);
}

/** Remove the chat's card file (chat deleted, or its cards can't be restored any more). */
export function deleteCardsFile(chatId: string): void {
	if (validId(chatId)) rmSync(cardsPath(chatId), { force: true });
}
