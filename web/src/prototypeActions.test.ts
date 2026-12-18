/**
 * Tests of prototypeActions (HTML prototype actions): `npx tsx src/prototypeActions.test.ts` (from web/). No Node types
 * in the web tsconfig, so failures throw at the end instead of setting an exit code.
 */
import { actionPrompt, clickValue, type FormControl, formValue } from "./prototypeActions.ts";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
	try {
		fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		failures.push(name);
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
	}
}
function eq<T>(got: T, want: T) {
	const g = JSON.stringify(got);
	const w = JSON.stringify(want);
	if (g !== w) throw new Error(`got ${g}, want ${w}`);
}

const editors: Record<string, string> = { svar: "$x^2$ är svaret", tom: "" };
const ed = (name: string) => editors[name] ?? "";
const click = (x: Partial<Parameters<typeof clickValue>[0]>) => clickValue({ dataValue: null, valueFrom: null, value: undefined, text: "", ...x }, ed);

test("click: data-value wins", () => {
	eq(click({ dataValue: "a", valueFrom: "svar", value: "v", text: "t" }), "a");
	eq(click({ dataValue: "" }), "");
});

test("click: data-value-from reads the editor's value", () => {
	eq(click({ valueFrom: "svar", text: "Skicka" }), "$x^2$ är svaret");
	eq(click({ valueFrom: "okänd", text: "Skicka" }), "");
});

test("click: the element's value, else its trimmed text", () => {
	eq(click({ value: "42", text: "x" }), "42");
	eq(click({ value: "", text: "  Visa ledtråd \n" }), "Visa ledtråd");
	eq(click({ text: " Nästa " }), "Nästa");
});

test("form: fields and editors in document order", () => {
	const controls: FormControl[] = [
		{ tag: "input", name: "namn", type: "text", value: "Leo" },
		{ tag: "math-editor", name: "svar" },
		{ tag: "select", name: "val", selected: ["b"] },
		{ tag: "textarea", name: "kommentar", value: "ok" },
	];
	eq(formValue(controls, ed), "namn=Leo, svar=$x^2$ är svaret, val=b, kommentar=ok");
});

test("form: unchecked, disabled, nameless and buttons are skipped", () => {
	const controls: FormControl[] = [
		{ tag: "input", name: "a", type: "checkbox", value: "on", checked: false },
		{ tag: "input", name: "b", type: "checkbox", value: "ja", checked: true },
		{ tag: "input", name: "c", type: "radio", value: "1", checked: false },
		{ tag: "input", name: "c", type: "radio", value: "2", checked: true },
		{ tag: "input", name: "d", type: "text", value: "x", disabled: true },
		{ tag: "input", name: "", type: "text", value: "y" },
		{ tag: "input", name: "e", type: "submit", value: "Skicka" },
		{ tag: "button", name: "f", value: "z" },
		{ tag: "math-editor", name: "tom" },
	];
	eq(formValue(controls, ed), "b=ja, c=2, tom=");
});

test("form: files and multi-selects", () => {
	eq(formValue([{ tag: "input", name: "bild", type: "file", files: 2 }], ed), "bild=[fil], bild=[fil]");
	eq(formValue([{ tag: "input", name: "bild", type: "file", files: 0 }], ed), "bild=[fil]");
	eq(formValue([{ tag: "select", name: "m", selected: ["a", "c"] }], ed), "m=a, m=c");
});

test("prompt text", () => {
	eq(actionPrompt("Ledtråd", "hint", "1"), '[prototyp "Ledtråd"] hint: 1');
});

console.log(`\n${passed} passed${failures.length ? `, FAILED: ${failures.join("; ")}` : ""}`);
if (failures.length) throw new Error(`${failures.length} failed`);
