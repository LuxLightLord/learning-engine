import { useRef, type RefObject } from "react";
import { dictationNotice, type DictationTarget, lastRecordingId } from "./dictation.ts";

type Field = HTMLTextAreaElement | HTMLInputElement;

/** What one recording inserted into the field (for Alt+N). */
interface InsertRecord {
	recordingId: number;
	/** Field value before the recording's first insertion. */
	before: string;
	/** Field value after its latest insertion. */
	after: string;
	/** The user changed the text between insertions. */
	dirty: boolean;
}

/**
 * Turns a controlled text field into a dictation target. insert: at the cursor (selection end), with a
 * space before it if the character before isn't whitespace (P6); the cursor moves after it. undo (Alt+N):
 * restores the value from before the recording if the field still holds exactly what the recording
 * produced; otherwise nothing is removed. Also returns a ref to the latest value (read after stop()).
 */
export function useTextTarget(
	id: string,
	ref: RefObject<Field | null>,
	value: string,
	setValue: (v: string) => void,
): { target: DictationTarget; latest: RefObject<string> } {
	const latest = useRef(value);
	latest.current = value;
	const setter = useRef(setValue);
	setter.current = setValue;
	const record = useRef<InsertRecord | undefined>(undefined);

	const write = (next: string, caret?: number) => {
		const el = ref.current;
		if (el) {
			el.value = next;
			if (caret !== undefined) el.setSelectionRange(caret, caret);
		}
		latest.current = next;
		setter.current(next);
	};

	const target = useRef<DictationTarget | undefined>(undefined);
	if (!target.current) {
		target.current = {
			id,
			insert(text: string) {
				const cur = latest.current;
				const rid = lastRecordingId();
				let rec = record.current;
				if (!rec || rec.recordingId !== rid) rec = record.current = { recordingId: rid, before: cur, after: cur, dirty: false };
				else if (cur !== rec.after) rec.dirty = true;
				const el = ref.current;
				const pos = el && el.value === cur ? (el.selectionEnd ?? cur.length) : cur.length;
				const prefix = pos > 0 && !/\s/.test(cur[pos - 1]) ? " " : "";
				const next = cur.slice(0, pos) + prefix + text + cur.slice(pos);
				write(next, pos + prefix.length + text.length);
				rec.after = next;
			},
			undo() {
				const rec = record.current;
				if (!rec || rec.recordingId !== lastRecordingId()) return;
				record.current = undefined;
				if (rec.dirty || latest.current !== rec.after) {
					dictationNotice("Texten ändrades under inspelningen, så inget togs bort.", "info");
					return;
				}
				write(rec.before, rec.before.length);
			},
		};
	}
	return { target: target.current, latest };
}
