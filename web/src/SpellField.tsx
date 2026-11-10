import { type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, type TextareaHTMLAttributes, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SpellMatch } from "./spellcheck.ts";
import { useSpellcheck } from "./useSpellcheck.ts";

/** Computed textarea styles the mirror must copy so its text wraps exactly like the textarea's. */
const COPIED = [
	"fontFamily",
	"fontSize",
	"fontWeight",
	"fontStyle",
	"fontStretch",
	"lineHeight",
	"letterSpacing",
	"wordSpacing",
	"textTransform",
	"textIndent",
	"tabSize",
	"paddingTop",
	"paddingLeft",
	"paddingBottom",
	"borderTopWidth",
	"borderRightWidth",
	"borderBottomWidth",
	"borderLeftWidth",
	"boxSizing",
] as const;

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "spellCheck" | "lang"> & {
	value: string;
	setValue: (v: string) => void;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
};

/**
 * A textarea with LanguageTool underlines (S6): a mirror div behind the (transparent) textarea renders the
 * same text invisibly, with each match in a <mark>. Clicking inside a match opens the suggestion popup.
 * The browser spellcheck is on only while LanguageTool is unavailable (S7).
 */
export function SpellField({ value, setValue, textareaRef: ref, className, onClick, onScroll, ...rest }: Props) {
	const sc = useSpellcheck(value, setValue, ref);
	const mirror = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState<{ match: SpellMatch; top: number; left: number } | undefined>();
	const popup = useRef<HTMLDivElement>(null);

	// Mirror: copy the textarea's metrics and size (also after auto-grow / manual resize) and its scroll.
	const sync = () => {
		const ta = ref.current;
		const mi = mirror.current;
		if (!ta || !mi) return;
		const cs = getComputedStyle(ta);
		for (const k of COPIED) mi.style[k] = cs[k];
		const scrollbar = ta.offsetWidth - ta.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
		mi.style.paddingRight = `${parseFloat(cs.paddingRight) + Math.max(0, scrollbar)}px`;
		mi.style.width = `${ta.offsetWidth}px`;
		mi.style.height = `${ta.offsetHeight}px`;
		mi.scrollTop = ta.scrollTop;
	};
	useLayoutEffect(sync);
	useEffect(() => {
		const ta = ref.current;
		if (!ta) return;
		const ro = new ResizeObserver(() => sync());
		ro.observe(ta);
		return () => ro.disconnect();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ref]);

	// Popup closes on typing (any value change), Escape, or a click outside it (L6).
	useEffect(() => setOpen(undefined), [value]);
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(undefined);
		const onDown = (e: MouseEvent) => !popup.current?.contains(e.target as Node) && setOpen(undefined);
		document.addEventListener("keydown", onKey);
		document.addEventListener("mousedown", onDown);
		return () => {
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("mousedown", onDown);
		};
	}, [open]);
	useEffect(() => {
		if (open && !sc.matches.includes(open.match)) setOpen(undefined);
	}, [open, sc.matches]);

	const handleClick = (ev: ReactMouseEvent<HTMLTextAreaElement>) => {
		onClick?.(ev);
		const ta = ev.currentTarget;
		if (ta.selectionStart !== ta.selectionEnd) return;
		const pos = ta.selectionStart;
		const i = sc.matches.findIndex((m) => m.offset <= pos && pos <= m.offset + m.length);
		const mark = i >= 0 ? mirror.current?.querySelector(`[data-i="${i}"]`) : null;
		if (!mark) return;
		const r = mark.getBoundingClientRect();
		setOpen({ match: sc.matches[i], top: r.bottom + 4, left: r.left });
	};

	// Mirror content: text with marks; a trailing space keeps a final empty line's height.
	const parts: ReactNode[] = [];
	let at = 0;
	sc.matches
		.map((m, i) => ({ m, i }))
		.sort((a, b) => a.m.offset - b.m.offset)
		.forEach(({ m, i }) => {
			if (m.offset < at || m.offset + m.length > value.length) return;
			parts.push(value.slice(at, m.offset));
			parts.push(
				<mark key={i} data-i={i} className={`lt-${m.kind}`}>
					{value.slice(m.offset, m.offset + m.length)}
				</mark>,
			);
			at = m.offset + m.length;
		});
	parts.push(value.slice(at) + " ");

	return (
		<div className={`spellfield${className ? ` ${className}` : ""}`}>
			<div ref={mirror} className="spell-mirror" aria-hidden>
				{parts}
			</div>
			<textarea
				{...rest}
				ref={ref}
				value={value}
				onChange={(ev) => setValue(ev.target.value)}
				onClick={handleClick}
				onScroll={(ev) => {
					onScroll?.(ev);
					if (mirror.current) mirror.current.scrollTop = ev.currentTarget.scrollTop;
				}}
				lang="sv"
				spellCheck={!sc.available}
			/>
			{open && (
				<div ref={popup} className="spell-popup" style={{ top: open.top, left: open.left }}>
					<div className="spell-msg">{open.match.message}</div>
					{open.match.replacements.length > 0 && (
						<div className="spell-sugg">
							{open.match.replacements.map((r) => (
								<button key={r} className="spell-fix" onClick={() => sc.apply(open.match, r)}>
									{r}
								</button>
							))}
						</div>
					)}
					<div className="spell-actions">
						<button
							onClick={() => {
								sc.ignore(open.match);
								setOpen(undefined);
							}}
						>
							Ignorera
						</button>
						{open.match.kind === "spelling" && (
							<button
								onClick={() => {
									void sc.addToDictionary(open.match);
									setOpen(undefined);
								}}
							>
								Lägg till i ordlista
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
