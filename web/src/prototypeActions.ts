/**
 * The action texts of an HTML prototype block (Archive/sandbox-fixes-plan.md, Phase 1), as pure functions over plain
 * descriptions of the DOM (PrototypeView.tsx builds them), so they can be unit-tested without a browser.
 * - click on [data-action] (not a form): data-value, else data-value-from="<name>" (that <math-editor>'s value), else
 *   the element's value, else its text;
 * - submitted form: every field as name=value, including the <math-editor name> values, in document order.
 * The prompt itself: [prototyp "<title>"] <action>: <value>.
 */

/** A [data-action] element that was clicked. */
export interface ClickedElement {
	dataValue: string | null;
	valueFrom: string | null;
	/** The element's `value` property (undefined: the element has none). */
	value: string | undefined;
	text: string;
}

/** The value a click on a [data-action] element sends. */
export function clickValue(el: ClickedElement, editorValue: (name: string) => string): string {
	if (el.dataValue !== null) return el.dataValue;
	if (el.valueFrom !== null) return editorValue(el.valueFrom);
	if (el.value !== undefined && el.value !== "") return el.value;
	return el.text.trim();
}

/** One control of a submitted form, in document order (a <math-editor> has tag "math-editor"). */
export interface FormControl {
	/** Lower-case tag name: input, select, textarea, button, math-editor, … */
	tag: string;
	name: string;
	/** input/button type (lower case). */
	type?: string;
	value?: string;
	checked?: boolean;
	disabled?: boolean;
	/** select: the values of the selected options. */
	selected?: string[];
	/** input type=file: the number of chosen files. */
	files?: number;
}

/** The form's fields as [name, value] in document order (as FormData without a submitter, plus the math editors). */
export function formFields(controls: FormControl[], editorValue: (name: string) => string): [string, string][] {
	const out: [string, string][] = [];
	for (const c of controls) {
		if (!c.name || c.disabled) continue;
		if (c.tag === "math-editor") {
			out.push([c.name, editorValue(c.name)]);
			continue;
		}
		if (c.tag === "button") continue;
		if (c.tag === "select") {
			for (const v of c.selected ?? []) out.push([c.name, v]);
			continue;
		}
		if (c.tag === "textarea") {
			out.push([c.name, c.value ?? ""]);
			continue;
		}
		if (c.tag !== "input") continue;
		const type = c.type ?? "text";
		if (type === "submit" || type === "button" || type === "reset" || type === "image") continue;
		if ((type === "checkbox" || type === "radio") && !c.checked) continue;
		if (type === "file") {
			for (let i = 0; i < Math.max(c.files ?? 0, 1); i++) out.push([c.name, "[fil]"]);
			continue;
		}
		out.push([c.name, c.value ?? (type === "checkbox" || type === "radio" ? "on" : "")]);
	}
	return out;
}

/** The value a submitted form sends: "name=value, …". */
export function formValue(controls: FormControl[], editorValue: (name: string) => string): string {
	return formFields(controls, editorValue)
		.map(([k, v]) => `${k}=${v}`)
		.join(", ");
}

/** The user prompt of a prototype action. */
export function actionPrompt(title: string, action: string, value: string): string {
	return `[prototyp "${title}"] ${action}: ${value}`;
}
