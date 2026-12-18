/**
 * MathLive `<math-field>` as a controlled React input (Archive/live-math-typing.md, Phase 1): value/onChange in LaTeX,
 * Enter → onEnter, a ⌨ button toggling MathLive's on-screen keyboard (hidden by default, M6). Setup per L10:
 * keyboard policy "manual", no sounds, fonts bundled by Vite from the mathlive package (mathlive/fonts.css), `.` decimals.
 */
import "mathlive/fonts.css";
import { MathfieldElement } from "mathlive";
import { normalizeMathLive } from "./mathMacros.ts";
import { type DetailedHTMLProps, type HTMLAttributes, type Ref, useEffect, useImperativeHandle, useRef } from "react";

MathfieldElement.fontsDirectory = null; // fonts come from mathlive/fonts.css
MathfieldElement.soundsDirectory = null;
MathfieldElement.keypressSound = null;
MathfieldElement.plonkSound = null;

declare module "react" {
	// biome-ignore lint/style/noNamespace: JSX intrinsic element declaration
	namespace JSX {
		interface IntrinsicElements {
			"math-field": DetailedHTMLProps<HTMLAttributes<MathfieldElement>, MathfieldElement> & { placeholder?: string };
		}
	}
}

/** Per-field setup shared by MathField and the inline boxes in MathEditor: keyboard policy (L10) + extra inline shortcuts. */
export function configureMathField(mf: MathfieldElement) {
	mf.mathVirtualKeyboardPolicy = "manual";
	// `abs` → |▢| with the caret inside (the server turns \left|…\right| into abs(…)).
	mf.inlineShortcuts = { ...mf.inlineShortcuts, abs: "\\left|#?\\right|" };
	// MathLive binds [IntlBackslash] (UK \ key) to "start a LaTeX command" on every layout; on Swedish keyboards that
	// physical key is `<`, so drop the binding and let the key type its own character. `\` (AltGr++) still works.
	mf.keybindings = mf.keybindings.filter(
		(kb) => !(kb.key === "[IntlBackslash]" && Array.isArray(kb.command) && kb.command[0] === "switchMode"),
	);
}

/** Toggle the on-screen math keyboard for this field (focuses it first: the keyboard types into the focused field). */
export function toggleMathKeyboard(field: { focus(): void } | null) {
	const kb = window.mathVirtualKeyboard;
	if (kb.visible) kb.hide();
	else {
		field?.focus();
		kb.show();
	}
}

/** Keys that don't count as typing (replaceOnType keeps the content for them). */
const NON_TYPING = new Set(["Enter", "Tab", "Escape", "Shift", "Control", "Alt", "Meta", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

export function MathField({
	value,
	onChange,
	onEnter,
	placeholder,
	autoFocus,
	replaceOnType,
	fieldRef,
}: {
	/** LaTeX. */
	value: string;
	onChange: (latex: string) => void;
	onEnter?: () => void;
	/** LaTeX shown while empty. */
	placeholder?: string;
	autoFocus?: boolean;
	/** The first typed key replaces the whole content (L6: the "Existerar ej" state). */
	replaceOnType?: boolean;
	fieldRef?: Ref<{ focus(): void } | null>;
}) {
	const el = useRef<MathfieldElement>(null);
	const handlers = useRef({ onChange, onEnter, replaceOnType });
	handlers.current = { onChange, onEnter, replaceOnType };
	useImperativeHandle(fieldRef, () => ({ focus: () => el.current?.focus() }), []);

	useEffect(() => {
		const mf = el.current!;
		configureMathField(mf);
		const onInput = () => handlers.current.onChange(normalizeMathLive(mf.value));
		// Capture on the host runs before MathLive's own handler inside the shadow DOM.
		const onKey = (ev: KeyboardEvent) => {
			if (ev.key === "Enter" && !ev.isComposing && !ev.shiftKey) {
				ev.preventDefault();
				ev.stopPropagation();
				handlers.current.onEnter?.();
				return;
			}
			if (handlers.current.replaceOnType && !ev.ctrlKey && !ev.metaKey && !NON_TYPING.has(ev.key)) {
				mf.setValue("", { silenceNotifications: true });
				if (ev.key === "Backspace" || ev.key === "Delete") {
					ev.preventDefault();
					handlers.current.onChange("");
				}
			}
		};
		mf.addEventListener("input", onInput);
		mf.addEventListener("keydown", onKey, { capture: true });
		if (autoFocus) requestAnimationFrame(() => mf.focus());
		return () => {
			mf.removeEventListener("input", onInput);
			mf.removeEventListener("keydown", onKey, { capture: true });
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Controlled value: only write when it differs (writing moves the caret). Compared normalized: onChange sends
	// `\mathrm{d}` while the field itself keeps MathLive's `\differentialD`.
	useEffect(() => {
		const mf = el.current!;
		if (normalizeMathLive(mf.value) !== value) mf.setValue(value, { silenceNotifications: true });
	}, [value]);

	return (
		<span className="math-input">
			<math-field ref={el} placeholder={placeholder} />
			<button
				type="button"
				className="math-kbd-toggle"
				title="Visa/dölj mattetangentbordet"
				tabIndex={-1}
				onMouseDown={(ev) => ev.preventDefault()}
				onClick={() => toggleMathKeyboard(el.current)}
			>
				⌨
			</button>
		</span>
	);
}
