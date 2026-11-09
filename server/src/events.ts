/**
 * In-process change notifications (dependency-free, avoids import cycles).
 * graph_changed: mastery, difficulties, topic progress, teaching/calibration runs or the graph itself
 * changed; open web apps refetch the course graph. Debounced, because one tool call often writes
 * several rows/notes.
 */

type Listener = (subject: string | undefined) => void;

const listeners = new Set<Listener>();
let timer: NodeJS.Timeout | undefined;
let pendingSubjects = new Set<string | undefined>();
const DEBOUNCE_MS = 300;

export function onGraphChanged(fn: Listener): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** Notify listeners (subject code, or undefined = could affect any subject). */
export function emitGraphChanged(subject?: string): void {
	pendingSubjects.add(subject);
	if (timer) return;
	timer = setTimeout(() => {
		timer = undefined;
		const subjects = pendingSubjects.has(undefined) ? [undefined] : [...pendingSubjects];
		pendingSubjects = new Set();
		for (const s of subjects) for (const l of listeners) l(s);
	}, DEBOUNCE_MS);
}
