/**
 * Sandbox prototype block of a puppet reply (Archive/sandbox-plan.md step 4, Archive/sandbox-fixes-plan.md Phase 1).
 * - html: free HTML in an open Shadow DOM inside the chat page (styles isolated, the app's CSS adopted). Its <script>s
 *   run once per mount, in order, as `new Function("root", "proto", code)`. Clicks on [data-action] elements and
 *   submitted forms are sent as a user prompt: [prototyp "<title>"] <action>: <value> (prototypeActions.ts).
 *   A placeholder <math-editor name="…" placeholder="…" rows="2"> becomes the real MathEditor (also when a script adds
 *   it later); its value (Markdown with $…$) is read by proto.value(name), data-value-from and form submits.
 * - component: a playground component by name (web/src/playground/registry.ts); an unknown name is an error box.
 */
import katex from "katex";
import { Component, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MathEditor } from "./MathEditor.tsx";
import { katexMacros } from "./mathMacros.ts";
import { registry } from "./playground/registry.ts";
import { actionPrompt, clickValue, type FormControl, formValue } from "./prototypeActions.ts";
import type { PrototypePart } from "./useEngine.ts";

/** The app's CSS as text (same-origin stylesheets: styles.css, KaTeX, …). */
function appCss(): string {
	const out: string[] = [];
	for (const sheet of [...document.styleSheets]) {
		try {
			for (const rule of [...sheet.cssRules]) out.push(rule.cssText);
		} catch {
			// cross-origin sheet: skip
		}
	}
	return out.join("\n");
}

/** One shared constructable stylesheet with the app's CSS, plus the host sheet (built for the first prototype). */
let sheets: CSSStyleSheet[] | undefined;
function prototypeSheets(): CSSStyleSheet[] {
	if (sheets) return sheets;
	const app = new CSSStyleSheet();
	app.replaceSync(appCss());
	const host = new CSSStyleSheet();
	host.replaceSync(":host{display:block;padding:8px}math-editor{display:block}");
	return (sheets = [app, host]);
}

/** What a prototype script gets as `proto`. */
export interface ProtoApi {
	/** Send an action as the user prompt [prototyp "<title>"] <action>: <value>. */
	send(action: string, value: string): void;
	/** The current Markdown of <math-editor name> ("" before it's mounted). */
	value(name: string): string;
	/** KaTeX HTML with the app's macros (errors as red text). */
	tex(latex: string, display?: boolean): string;
	/** addEventListener that's removed when the block unmounts. */
	on(target: EventTarget, type: string, fn: (ev: Event) => void, opts?: AddEventListenerOptions | boolean): void;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A stable React key per <math-editor> element. */
const editorKeys = new WeakMap<Element, number>();
let nextEditorKey = 1;
function editorKey(el: Element): string {
	let k = editorKeys.get(el);
	if (k === undefined) editorKeys.set(el, (k = nextEditorKey++));
	return String(k);
}

/** A form's controls (and math editors) in document order, as plain descriptions. */
function formControls(form: HTMLFormElement): FormControl[] {
	return [...form.querySelectorAll("input, select, textarea, button, math-editor")].map((el): FormControl => {
		const tag = el.tagName.toLowerCase();
		const name = el.getAttribute("name") ?? "";
		if (tag === "math-editor") return { tag, name };
		if (el instanceof HTMLSelectElement) return { tag, name, disabled: el.disabled, selected: [...el.selectedOptions].map((o) => o.value) };
		if (el instanceof HTMLInputElement) {
			return { tag, name, type: el.type.toLowerCase(), value: el.value, checked: el.checked, disabled: el.disabled, files: el.files?.length ?? 0 };
		}
		if (el instanceof HTMLTextAreaElement) return { tag, name, value: el.value, disabled: el.disabled };
		return { tag, name, disabled: (el as HTMLButtonElement).disabled };
	});
}

/** An HTML prototype block in a shadow root (also used by /playground). */
export function HtmlPrototype({ part, onAction }: { part: { title: string; html: string }; onAction: (text: string) => void }) {
	const hostRef = useRef<HTMLDivElement>(null);
	const [error, setError] = useState<string>();
	/** The <math-editor> elements currently in the shadow root. */
	const [editors, setEditors] = useState<Element[]>([]);
	/** The editors' values by name (kept when a script renders an editor away and back). */
	const [values, setValues] = useState<Record<string, string>>({});
	const valuesRef = useRef(values);
	const onActionRef = useRef(onAction);
	onActionRef.current = onAction;

	const setValue = useCallback((name: string, v: string) => {
		valuesRef.current = { ...valuesRef.current, [name]: v };
		setValues(valuesRef.current);
	}, []);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
		root.adoptedStyleSheets = prototypeSheets();
		root.innerHTML = part.html;
		setError(undefined);
		let live = true;
		const cleanups: (() => void)[] = [];
		const fail = (err: unknown) => {
			if (live) setError((e) => e ?? errorText(err));
		};
		const editorValue = (name: string) => valuesRef.current[name] ?? "";
		const send = (action: string, value: string) => onActionRef.current(actionPrompt(part.title, action, value));
		const guard =
			<A extends unknown[], R>(fn: (...a: A) => R) =>
			(...a: A): R => {
				try {
					return fn(...a);
				} catch (err) {
					fail(err);
					throw err;
				}
			};
		const proto: ProtoApi = {
			send: guard((action: string, value: string) => send(String(action), String(value ?? ""))),
			value: guard((name: string) => editorValue(name)),
			tex: guard((latex: string, display = false) =>
				katex.renderToString(String(latex), { displayMode: display, trust: true, strict: false, throwOnError: false, macros: katexMacros() }),
			),
			on: guard((target: EventTarget, type: string, fn: (ev: Event) => void, opts?: AddEventListenerOptions | boolean) => {
				const wrapped = (ev: Event) => {
					try {
						fn(ev);
					} catch (err) {
						fail(err);
					}
				};
				target.addEventListener(type, wrapped, opts);
				cleanups.push(() => target.removeEventListener(type, wrapped, opts));
			}),
		};

		// <math-editor> placeholders, also those a script adds or removes later.
		let current: Element[] = [];
		const scan = () => {
			const found = [...root.querySelectorAll("math-editor")];
			if (found.length === current.length && found.every((el, i) => el === current[i])) return;
			current = found;
			setEditors(found);
		};
		const observer = new MutationObserver(scan);
		observer.observe(root, { childList: true, subtree: true });
		scan();

		// Actions, delegated on the shadow root.
		const onClick = (ev: Event) => {
			const el = ev.target instanceof Element ? ev.target.closest("[data-action]") : null;
			if (!el || el.tagName === "FORM") return;
			ev.preventDefault();
			const v = (el as HTMLInputElement).value;
			const value = clickValue(
				{ dataValue: el.getAttribute("data-value"), valueFrom: el.getAttribute("data-value-from"), value: typeof v === "string" ? v : undefined, text: el.textContent ?? "" },
				editorValue,
			);
			send(el.getAttribute("data-action") ?? "", value);
		};
		const onSubmit = (ev: Event) => {
			ev.preventDefault();
			const form = ev.target as HTMLFormElement;
			send(form.getAttribute("data-action") || "submit", formValue(formControls(form), editorValue));
		};
		root.addEventListener("click", onClick);
		root.addEventListener("submit", onSubmit);

		// The scripts, once per mount, in order (innerHTML doesn't run them).
		for (const script of [...root.querySelectorAll("script")]) {
			const code = script.textContent ?? "";
			script.remove();
			try {
				new Function("root", "proto", code)(root, proto);
			} catch (err) {
				fail(err);
			}
		}

		return () => {
			live = false;
			observer.disconnect();
			root.removeEventListener("click", onClick);
			root.removeEventListener("submit", onSubmit);
			for (const c of cleanups) c();
			root.innerHTML = "";
			setEditors([]);
		};
	}, [part.html, part.title]);

	return (
		<>
			{error && <div className="msg error">Prototypen kraschade: {error}</div>}
			<div ref={hostRef} className="prototype-host" />
			{editors.map((el) => {
				const name = el.getAttribute("name") ?? "";
				const rows = Number(el.getAttribute("rows"));
				return createPortal(
					<MathEditor
						value={values[name] ?? ""}
						setValue={(v) => setValue(name, v)}
						placeholder={el.getAttribute("placeholder") ?? undefined}
						minRows={Number.isFinite(rows) && rows >= 1 ? rows : 1}
					/>,
					el,
					editorKey(el),
				);
			})}
		</>
	);
}

/** A component that throws on bad props shows an error box instead of breaking the chat. */
export class PrototypeBoundary extends Component<{ children: ReactNode }, { error?: string }> {
	state: { error?: string } = {};
	static getDerivedStateFromError(err: unknown) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
	render() {
		return this.state.error ? <div className="msg error">Komponenten kraschade: {this.state.error}</div> : this.props.children;
	}
}

export function PrototypeView({ part, onAction }: { part: PrototypePart; onAction: (text: string) => void }) {
	let body;
	if ("html" in part) body = <HtmlPrototype part={part} onAction={onAction} />;
	else {
		const entry = registry[part.component];
		body = entry ? (
			<PrototypeBoundary>{entry.render(part.props ?? {})}</PrototypeBoundary>
		) : (
			<div className="msg error">
				Okänd komponent <code>{part.component}</code>. Finns: {Object.keys(registry).join(", ") || "(inga)"}.
			</div>
		);
	}
	return (
		<div className="prototype">
			<div className="prototype-title">Prototyp · {part.title}</div>
			{body}
		</div>
	);
}
