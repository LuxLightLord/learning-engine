/**
 * Unsent card input kept in the browser (Archive/chat-runtime-plan.md, R5): localStorage `engine.draft.<cardId>` =
 * `{saved_at, …fields}`. Saved on change (debounced), read when an open card mounts, removed once the card is no
 * longer open. Not photos. Drafts older than 14 days are pruned at page load.
 */
import { useEffect, useRef } from "react";

const PREFIX = "engine.draft.";
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const SAVE_DEBOUNCE_MS = 300;

/** The card's draft fields (undefined: none, or unreadable). */
export function getDraft<T extends object>(cardId: string): Partial<T> | undefined {
	try {
		const raw = localStorage.getItem(PREFIX + cardId);
		if (!raw) return undefined;
		const d = JSON.parse(raw) as unknown;
		if (!d || typeof d !== "object" || Array.isArray(d)) return undefined;
		const { saved_at: _s, ...fields } = d as { saved_at?: string };
		return fields as Partial<T>;
	} catch {
		return undefined;
	}
}

export function setDraft(cardId: string, fields: object): void {
	try {
		localStorage.setItem(PREFIX + cardId, JSON.stringify({ saved_at: new Date().toISOString(), ...fields }));
	} catch {
		// storage full or blocked: the draft is simply not kept
	}
}

export function removeDraft(cardId: string): void {
	try {
		localStorage.removeItem(PREFIX + cardId);
	} catch {
		// ignore
	}
}

/** Remove drafts older than 14 days (and unreadable ones). Called once at page load. */
export function pruneDrafts(): void {
	try {
		const now = Date.now();
		for (let i = localStorage.length - 1; i >= 0; i--) {
			const key = localStorage.key(i);
			if (!key?.startsWith(PREFIX)) continue;
			let saved = Number.NaN;
			try {
				saved = new Date((JSON.parse(localStorage.getItem(key) ?? "") as { saved_at?: string }).saved_at ?? "").getTime();
			} catch {
				// unreadable → removed
			}
			if (!(now - saved < MAX_AGE_MS)) localStorage.removeItem(key);
		}
	} catch {
		// ignore
	}
}

/**
 * Keep a card's unsent input: while open, save `fields` on change (debounced; written at once when the card unmounts,
 * e.g. on a chat switch); empty input removes the draft. Once the card is no longer open, the draft is removed.
 */
export function useDraft(cardId: string, open: boolean, fields: object, empty: boolean): void {
	const json = JSON.stringify(fields);
	const mounted = useRef(false);
	/** The latest unsaved write (flushed on unmount). */
	const pending = useRef<(() => void) | null>(null);
	useEffect(() => {
		if (!open) {
			pending.current = null;
			removeDraft(cardId);
			return;
		}
		// The first run is the restored (or empty) input: nothing new to save.
		if (!mounted.current) {
			mounted.current = true;
			return;
		}
		const write = () => {
			pending.current = null;
			if (empty) removeDraft(cardId);
			else setDraft(cardId, JSON.parse(json) as object);
		};
		pending.current = write;
		const t = window.setTimeout(write, SAVE_DEBOUNCE_MS);
		return () => window.clearTimeout(t);
	}, [cardId, open, json, empty]);
	useEffect(() => () => pending.current?.(), []);
}
