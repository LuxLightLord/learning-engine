import { type RefObject, useEffect, useReducer, useRef } from "react";
import { addWord, checkText, type SpellMatch, useSpellcheckAvailable } from "./spellcheck.ts";

const DEBOUNCE_MS = 1000;

/** A spot the user chose to ignore (L2): dropped when the text there changes. */
interface Ignored {
	offset: number;
	length: number;
	ruleId: string;
}

interface State {
	/** The text the matches/ignored spots refer to. */
	text: string;
	matches: SpellMatch[];
	ignored: Ignored[];
}

type Span = { offset: number; length: number };

/**
 * Maps spans from `prev` to `next` through a common-prefix/common-suffix diff: spans after the edit shift,
 * spans overlapping (or touching) the edit are dropped.
 */
function mapSpans<T extends Span>(spans: T[], prev: string, next: string): T[] {
	if (spans.length === 0) return spans;
	const max = Math.min(prev.length, next.length);
	let p = 0;
	while (p < max && prev[p] === next[p]) p++;
	let s = 0;
	while (s < max - p && prev[prev.length - 1 - s] === next[next.length - 1 - s]) s++;
	const editEnd = prev.length - s;
	const delta = next.length - prev.length;
	const out: T[] = [];
	for (const m of spans) {
		const end = m.offset + m.length;
		if (end < p) out.push(m);
		else if (m.offset > editEnd) out.push({ ...m, offset: m.offset + delta });
	}
	return out;
}

const sameSpot = (a: Ignored, m: SpellMatch) => a.offset === m.offset && a.length === m.length && a.ruleId === m.ruleId;

/**
 * LanguageTool checks for a controlled textarea: checks `value` 1 s after the last change (S5) while
 * LanguageTool is available; existing underlines follow edits until the next check.
 */
export function useSpellcheck(value: string, setValue: (v: string) => void, ref: RefObject<HTMLTextAreaElement | null>) {
	const available = useSpellcheckAvailable();
	const [, rerender] = useReducer((n: number) => n + 1, 0);
	const st = useRef<State>({ text: value, matches: [], ignored: [] });
	if (st.current.text !== value) {
		const prev = st.current;
		st.current = { text: value, matches: mapSpans(prev.matches, prev.text, value), ignored: mapSpans(prev.ignored, prev.text, value) };
	}
	const reqId = useRef(0);
	const latest = useRef(value);
	latest.current = value;

	const runCheck = async () => {
		const text = latest.current;
		const id = ++reqId.current;
		if (!text.trim()) {
			st.current = { ...st.current, matches: [] };
			rerender();
			return;
		}
		const matches = await checkText(text);
		if (id !== reqId.current || text !== latest.current || st.current.text !== text) return;
		st.current = { ...st.current, matches: (matches ?? []).filter((m) => !st.current.ignored.some((i) => sameSpot(i, m))) };
		rerender();
	};

	// Debounced check after every change (typed or dictated), and when LanguageTool becomes available.
	useEffect(() => {
		if (!available) return;
		const t = setTimeout(() => void runCheck(), DEBOUNCE_MS);
		return () => clearTimeout(t);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [value, available]);

	const removeMatch = (m: SpellMatch) => {
		st.current = { ...st.current, matches: st.current.matches.filter((x) => x !== m) };
		rerender();
	};

	return {
		available,
		matches: available ? st.current.matches : [],
		ignore(m: SpellMatch) {
			st.current = { ...st.current, ignored: [...st.current.ignored, { offset: m.offset, length: m.length, ruleId: m.ruleId }] };
			removeMatch(m);
		},
		apply(m: SpellMatch, replacement: string) {
			const cur = latest.current;
			const next = cur.slice(0, m.offset) + replacement + cur.slice(m.offset + m.length);
			const caret = m.offset + replacement.length;
			const el = ref.current;
			if (el) {
				el.value = next;
				el.focus();
				el.setSelectionRange(caret, caret);
			}
			latest.current = next;
			setValue(next); // the value change schedules the recheck
		},
		async addToDictionary(m: SpellMatch) {
			const word = latest.current.slice(m.offset, m.offset + m.length);
			removeMatch(m);
			if (await addWord(word)) await runCheck();
		},
	};
}
