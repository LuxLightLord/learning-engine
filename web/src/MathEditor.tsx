/**
 * Rich-text editor with inline math boxes (Archive/live-math-typing.md, M2/M4/M7/M8, L1–L5): TipTap with only
 * Document, Paragraph, Text, HardBreak, UndoRedo, Placeholder and an `inlineMath` atom (attr `latex`). The value is
 * Markdown with `$…$` (mathMarkdown.ts).
 *
 * L1: a math box not being edited is KaTeX; clicking it or moving the caret into it with ←/→ swaps it for a live
 * `<math-field>` (← enters at the end, → at the start, a click at the end). Only one live field at a time.
 * Opening a box: Ctrl+M, typing `$` or the ∑ button. Leaving it: → at its end (← at its start), Esc, Enter or `$`
 * (L5). Backspace on an empty box removes it; a box opened by `$` then leaves a plain `$` (literal dollar).
 */
import { Extension, mergeAttributes, Node } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import HardBreak from "@tiptap/extension-hard-break";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { EditorContent, useEditor } from "@tiptap/react";
import katex from "katex";
import { katexMacros, normalizeMathLive } from "./mathMacros.ts";
import { MathfieldElement } from "mathlive";
import { type CSSProperties, type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { configureMathField, toggleMathKeyboard } from "./MathField.tsx";
import { parseMarkdown, serializeDoc } from "./mathMarkdown.ts";

type Side = "start" | "end";
type Exit = "before" | "after" | "stay";

/** Per-editor state of the math boxes (one live field at a time). */
interface MathCtl {
	active: MathView | undefined;
	views: WeakMap<globalThis.Node, MathView>;
}
const ctls = new WeakMap<EditorView, MathCtl>();
function ctlOf(view: EditorView): MathCtl {
	let c = ctls.get(view);
	if (!c) ctls.set(view, (c = { active: undefined, views: new WeakMap() }));
	return c;
}

/** Open the math box at `pos` as a live field. */
function openBoxAt(view: EditorView, pos: number, side: Side, byDollar = false): boolean {
	const dom = view.nodeDOM(pos);
	const mv = dom ? ctlOf(view).views.get(dom) : undefined;
	if (!mv) return false;
	mv.open(side, byDollar);
	return true;
}

/** Insert an empty math box at the selection and open it. */
function insertBox(view: EditorView, byDollar: boolean): boolean {
	const type = view.state.schema.nodes.inlineMath;
	if (!type) return false;
	const { from, to } = view.state.selection;
	view.dispatch(view.state.tr.replaceRangeWith(from, to, type.create({ latex: "" })).scrollIntoView());
	return openBoxAt(view, from, "end", byDollar);
}

const renderKatex = (el: HTMLElement, latex: string) => {
	el.innerHTML = latex.trim() ? katex.renderToString(latex, { throwOnError: false, displayMode: false, macros: katexMacros() }) : '<span class="math-node-empty">∑</span>';
};

/** NodeView of one inline math box: KaTeX, or a live <math-field> while edited. */
class MathView {
	dom: HTMLElement;
	private mf: MathfieldElement | undefined;
	private byDollar = false;
	private closing = false;

	constructor(
		private node: PMNode,
		private view: EditorView,
		private getPos: () => number | undefined,
	) {
		this.dom = document.createElement("span");
		this.dom.className = "math-node";
		this.dom.contentEditable = "false";
		renderKatex(this.dom, node.attrs.latex as string);
		ctlOf(view).views.set(this.dom, this);
		this.dom.addEventListener("mousedown", (ev) => {
			if (this.mf) return;
			ev.preventDefault();
			this.open("end");
		});
	}

	get editing() {
		return !!this.mf;
	}

	open(side: Side, byDollar = false) {
		if (this.mf) return;
		const ctl = ctlOf(this.view);
		if (ctl.active && ctl.active !== this) ctl.active.close("stay");
		ctl.active = this;
		this.byDollar = byDollar;
		const mf = new MathfieldElement();
		this.mf = mf;
		this.dom.innerHTML = "";
		this.dom.classList.add("editing");
		this.dom.appendChild(mf);
		configureMathField(mf); // after mounting: MathLive's inlineShortcuts setter throws on an unmounted field
		mf.value = this.node.attrs.latex as string;
		mf.addEventListener("input", () => this.sync());
		mf.addEventListener("keydown", (ev) => this.onKey(ev), { capture: true });
		mf.addEventListener("move-out", (ev) => {
			const dir = (ev as CustomEvent<{ direction: string }>).detail.direction;
			if (dir !== "forward" && dir !== "backward") return;
			ev.preventDefault();
			this.close(dir === "forward" ? "after" : "before");
		});
		mf.addEventListener("focusout", () => {
			// Clicking elsewhere (also in the text): keep the content, show KaTeX, let ProseMirror place the caret.
			if (!this.closing && this.mf === mf) this.close("stay");
		});
		mf.focus();
		try {
			mf.executeCommand(side === "start" ? "moveToMathfieldStart" : "moveToMathfieldEnd");
		} catch {
			// not ready yet: the caret stays at MathLive's default (the end)
		}
	}

	private onKey(ev: KeyboardEvent) {
		if (ev.isComposing) return;
		if (ev.key === "Enter" || ev.key === "Escape" || ev.key === "$") {
			ev.preventDefault();
			ev.stopPropagation();
			this.close("after");
		} else if (ev.key === "Backspace" && !this.mf?.value.trim()) {
			ev.preventDefault();
			ev.stopPropagation();
			this.removeEmpty();
		}
	}

	/** Write the field's LaTeX into the node (each keystroke). */
	private sync() {
		const pos = this.getPos();
		if (!this.mf || pos === undefined) return;
		const latex = normalizeMathLive(this.mf.value);
		if (latex === this.node.attrs.latex) return;
		this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { latex }));
	}

	/** Backspace on an empty box: remove it (a box opened by `$` leaves a plain `$`). */
	private removeEmpty() {
		const pos = this.getPos();
		const byDollar = this.byDollar;
		this.teardown();
		if (pos === undefined) return;
		const tr = this.view.state.tr;
		if (byDollar) tr.replaceWith(pos, pos + 1, this.view.state.schema.text("$"));
		else tr.delete(pos, pos + 1);
		tr.setSelection(TextSelection.create(tr.doc, pos + (byDollar ? 1 : 0)));
		this.view.dispatch(tr);
		this.view.focus();
	}

	/** Leave the live field: empty boxes are removed; the caret goes before/after the box (or stays where a click put it). */
	close(exit: Exit) {
		if (!this.mf || this.closing) return;
		this.closing = true;
		this.sync();
		const pos = this.getPos();
		const empty = !this.mf.value.trim();
		this.teardown();
		if (pos !== undefined) {
			const tr = this.view.state.tr;
			if (empty) tr.delete(pos, pos + 1);
			if (exit !== "stay") tr.setSelection(TextSelection.create(tr.doc, empty || exit === "before" ? pos : pos + 1));
			if (tr.docChanged || exit !== "stay") this.view.dispatch(tr);
			if (exit !== "stay") this.view.focus();
		}
		this.closing = false;
	}

	/** Back to KaTeX. */
	private teardown() {
		const ctl = ctlOf(this.view);
		if (ctl.active === this) ctl.active = undefined;
		this.mf = undefined;
		this.dom.classList.remove("editing");
		renderKatex(this.dom, this.node.attrs.latex as string);
	}

	/** The live field (for the ⌨ toggle). */
	field(): MathfieldElement | undefined {
		return this.mf;
	}

	update(node: PMNode) {
		if (node.type !== this.node.type) return false;
		const changed = node.attrs.latex !== this.node.attrs.latex;
		this.node = node;
		if (changed && !this.mf) renderKatex(this.dom, node.attrs.latex as string);
		return true;
	}

	// ProseMirror stays out of the live field's events and DOM.
	stopEvent(ev: Event) {
		if (!this.dom.contains(ev.target as globalThis.Node)) return false;
		return !!this.mf || ev.type === "mousedown";
	}
	ignoreMutation() {
		return true;
	}
	selectNode() {
		this.open("end");
	}
	deselectNode() {}
	destroy() {
		const ctl = ctlOf(this.view);
		if (ctl.active === this) ctl.active = undefined;
		this.mf = undefined;
	}
}

const InlineMath = Node.create({
	name: "inlineMath",
	group: "inline",
	inline: true,
	atom: true,
	selectable: true,
	addAttributes() {
		return { latex: { default: "" } };
	},
	parseHTML() {
		return [{ tag: "span[data-latex]", getAttrs: (el) => ({ latex: (el as HTMLElement).dataset.latex ?? "" }) }];
	},
	renderHTML({ node, HTMLAttributes }) {
		return ["span", mergeAttributes(HTMLAttributes, { "data-latex": node.attrs.latex }), `$${node.attrs.latex}$`];
	},
	renderText({ node }) {
		return `$${node.attrs.latex}$`;
	},
	addNodeView() {
		return ({ node, view, getPos }) => new MathView(node, view, getPos);
	},
	addKeyboardShortcuts() {
		return {
			"Mod-m": ({ editor }) => insertBox(editor.view, false),
			ArrowRight: ({ editor }) => {
				const { selection } = editor.state;
				if (!selection.empty || selection.$from.nodeAfter?.type.name !== "inlineMath") return false;
				return openBoxAt(editor.view, selection.from, "start");
			},
			ArrowLeft: ({ editor }) => {
				const { selection } = editor.state;
				const before = selection.$from.nodeBefore;
				if (!selection.empty || before?.type.name !== "inlineMath") return false;
				return openBoxAt(editor.view, selection.from - before.nodeSize, "end");
			},
		};
	},
	addProseMirrorPlugins() {
		return [
			new Plugin({
				props: {
					// `$` (AltGr+4) opens a box (M4); pasted text is not converted (handleTextInput only sees typing).
					handleTextInput: (view, _from, _to, text) => (text === "$" ? insertBox(view, true) : false),
				},
			}),
		];
	},
});

/**
 * Enter = onEnter (chat: send) when given; Shift+Enter = new line (HardBreak's own shortcut). The option is a getter, not
 * a ref object: `configure()` deep-copies plain objects, so a ref would freeze the first render's onEnter (stale closure).
 */
const EnterKey = Extension.create<{ getOnEnter: () => (() => void) | undefined }>({
	name: "enterKey",
	priority: 1000,
	addOptions() {
		return { getOnEnter: () => undefined };
	},
	addKeyboardShortcuts() {
		return {
			Enter: () => {
				const fn = this.options.getOnEnter();
				if (!fn) return false;
				fn();
				return true;
			},
		};
	},
});

const isFileDrag = (dt: DataTransfer | null) => !!dt && [...dt.types].includes("Files");

export function MathEditor({
	value,
	setValue,
	onEnter,
	onPaste,
	placeholder,
	minRows = 1,
	maxRows = 10,
	disabled,
	className,
	autoFocus,
	editorRef,
}: {
	/** Markdown with `$…$`. */
	value: string;
	setValue: (v: string) => void;
	/** Enter outside a math box (chat: send). Without it Enter makes a new line. */
	onEnter?: () => void;
	/** Clipboard paste; call preventDefault to take it over (images/PDFs). Text is pasted as plain text. */
	onPaste?: (ev: ClipboardEvent) => void;
	placeholder?: string;
	minRows?: number;
	maxRows?: number;
	disabled?: boolean;
	className?: string;
	autoFocus?: boolean;
	/** focus() puts the caret at the end. */
	editorRef?: Ref<{ focus(): void } | null>;
}) {
	const last = useRef(value);
	const cb = useRef({ setValue, onPaste });
	cb.current = { setValue, onPaste };
	const enterRef = useRef(onEnter);
	enterRef.current = onEnter;

	const editor = useEditor({
		extensions: [
			Document,
			Paragraph,
			Text,
			HardBreak,
			UndoRedo,
			Placeholder.configure({ placeholder: placeholder ?? "" }),
			InlineMath,
			EnterKey.configure({ getOnEnter: () => enterRef.current }),
		],
		content: parseMarkdown(value),
		editable: !disabled,
		autofocus: autoFocus ? "end" : false,
		editorProps: {
			attributes: { lang: "sv", spellcheck: "true", class: "math-editor-content" },
			handlePaste: (view, ev) => {
				cb.current.onPaste?.(ev);
				if (ev.defaultPrevented) return true;
				const text = ev.clipboardData?.getData("text/plain");
				if (!text) return false;
				view.pasteText(text, ev);
				return true;
			},
			// Files dropped on the editor bubble to the app's drop handler (attachments) instead of being inserted.
			handleDrop: (_view, ev) => isFileDrag(ev.dataTransfer),
		},
		onUpdate: ({ editor }) => {
			const md = serializeDoc(editor.getJSON());
			if (md === last.current) return;
			last.current = md;
			cb.current.setValue(md);
		},
	});

	useImperativeHandle(editorRef, () => ({ focus: () => editor?.commands.focus("end") }), [editor]);

	// Controlled value: set from outside (clearing after send, reset) only when it differs from what we produced.
	useEffect(() => {
		if (!editor || value === last.current) return;
		last.current = value;
		editor.commands.setContent(parseMarkdown(value), { emitUpdate: false });
	}, [editor, value]);

	useEffect(() => {
		editor?.setEditable(!disabled);
	}, [editor, disabled]);

	const openBox = () => {
		if (!editor) return;
		editor.view.focus();
		insertBox(editor.view, false);
	};
	const keyboard = () => {
		if (!editor) return;
		const active = ctlOf(editor.view).active;
		if (active) return toggleMathKeyboard(active.field() ?? null);
		if (window.mathVirtualKeyboard.visible) return window.mathVirtualKeyboard.hide();
		openBox();
		const opened = ctlOf(editor.view).active;
		toggleMathKeyboard(opened?.field() ?? null);
	};

	const style = { "--min-rows": minRows, "--max-rows": maxRows } as CSSProperties;
	return (
		<div className={`math-editor${className ? ` ${className}` : ""}${disabled ? " disabled" : ""}`} style={style}>
			<EditorContent editor={editor} className="math-editor-scroll" />
			<div className="math-editor-tools">
				<button type="button" tabIndex={-1} title="Matte (Ctrl+M eller $)" disabled={disabled} onMouseDown={(ev) => ev.preventDefault()} onClick={openBox}>
					∑
				</button>
				<button type="button" tabIndex={-1} title="Visa/dölj mattetangentbordet" disabled={disabled} onMouseDown={(ev) => ev.preventDefault()} onClick={keyboard}>
					⌨
				</button>
			</div>
		</div>
	);
}

