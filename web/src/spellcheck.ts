/**
 * Swedish spellcheck (local LanguageTool via the Engine server). Module-level availability store: probed on
 * load, every 30 s while unavailable (LanguageTool takes a few seconds to start) and after a failed check.
 * While unavailable the fields fall back to the browser spellcheck (S7).
 */
import { useSyncExternalStore } from "react";

export interface SpellMatch {
	offset: number;
	length: number;
	message: string;
	replacements: string[];
	kind: "spelling" | "grammar";
	ruleId: string;
}

const RETRY_MS = 30_000;

let available = false;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => listeners.delete(l);
};
let retry: ReturnType<typeof setTimeout> | undefined;

function setAvailable(v: boolean): void {
	if (retry) clearTimeout(retry);
	retry = v ? undefined : setTimeout(() => void probe(), RETRY_MS);
	if (v === available) return;
	available = v;
	for (const l of listeners) l();
}

let probing = false;
async function probe(): Promise<void> {
	if (probing) return;
	probing = true;
	try {
		const res = await fetch("/api/spellcheck/status");
		setAvailable(res.ok && ((await res.json()) as { available: boolean }).available === true);
	} catch {
		setAvailable(false);
	} finally {
		probing = false;
	}
}
void probe();

export function useSpellcheckAvailable(): boolean {
	return useSyncExternalStore(subscribe, () => available);
}

/** Checks text. Returns undefined (and re-probes availability) if the check failed. */
export async function checkText(text: string): Promise<SpellMatch[] | undefined> {
	try {
		const res = await fetch("/api/spellcheck", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text }),
		});
		const body = res.ok ? ((await res.json()) as { available: boolean; matches?: SpellMatch[] }) : undefined;
		if (body?.available && body.matches) return body.matches;
	} catch {
		// fall through
	}
	void probe();
	return undefined;
}

/** Adds a word to the personal word list (languagetool-words.txt). */
export async function addWord(word: string): Promise<boolean> {
	try {
		const res = await fetch("/api/spellcheck/words", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ word }),
		});
		return res.ok;
	} catch {
		return false;
	}
}
