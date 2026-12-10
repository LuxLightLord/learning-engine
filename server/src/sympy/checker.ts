/**
 * Client for the SymPy helper (sympy/checker.py, plan C): a long-lived Python process speaking JSON
 * lines over stdin/stdout. Started lazily, restarted after a crash; a request that exceeds its timeout
 * kills the process (it's restarted on the next request) and counts as "undecided".
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { ENGINE_ROOT } from "../config.ts";

export type AnswerType = "expression" | "ode" | "tuple" | "set" | "limit" | "interval" | "text";
export const ANSWER_TYPES: readonly AnswerType[] = ["expression", "ode", "tuple", "set", "limit", "interval", "text"];

/** Answer spec (stored per part in exercises.answer_parts[].spec). */
export type AnswerSpec =
	| { type: "expression"; value: string; vars?: string[]; tolerance?: number }
	| { type: "ode"; equation: string; function: string; var: string; order: number; particular?: boolean; conditions?: string[] }
	| { type: "tuple"; values: string[]; ordered?: boolean }
	| { type: "set"; values: string[] }
	| { type: "limit"; value: string; tolerance?: number }
	| { type: "interval"; value: string }
	| { type: "text"; key: string };

export type CheckResult = { result: "correct" | "incorrect" | "undecided"; note: string };

const SCRIPT = path.join(ENGINE_ROOT, "sympy", "checker.py");
const PYTHON = process.env.PYTHON?.trim() || "python";
const START_TIMEOUT_MS = 30_000;
export const CHECK_TIMEOUT_MS = 5_000;
const PREVIEW_TIMEOUT_MS = 3_000;

type Pending = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

class SympyHelper {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private ready: Promise<void> | undefined;
	private pending = new Map<number, Pending>();
	private nextId = 1;
	private stderr = "";

	private start(): Promise<void> {
		const proc = spawn(PYTHON, ["-u", SCRIPT], { cwd: path.dirname(SCRIPT), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		this.proc = proc;
		this.stderr = "";
		proc.stdout.setEncoding("utf8");
		proc.stderr.setEncoding("utf8");
		proc.stdin.setDefaultEncoding("utf8");
		createInterface({ input: proc.stdout }).on("line", (line) => {
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(line) as Record<string, unknown>;
			} catch {
				return;
			}
			const p = this.pending.get(msg.id as number);
			if (!p) return;
			this.pending.delete(msg.id as number);
			clearTimeout(p.timer);
			p.resolve(msg);
		});
		proc.stderr.on("data", (d: string) => {
			this.stderr = (this.stderr + d).slice(-2000);
		});
		const onGone = (why: string) => {
			if (this.proc !== proc) return;
			this.proc = undefined;
			this.ready = undefined;
			const err = new Error(`SymPy helper stopped (${why})${this.stderr ? `: ${this.stderr.trim().split("\n").pop()}` : ""}`);
			for (const [id, p] of this.pending) {
				clearTimeout(p.timer);
				p.reject(err);
				this.pending.delete(id);
			}
		};
		proc.on("error", (e) => onGone(`could not start "${PYTHON}": ${e.message}`));
		proc.on("exit", (code) => onGone(`exit code ${code}`));
		// First request also waits for `import sympy` (about a second).
		return this.send({ op: "ping" }, START_TIMEOUT_MS, proc).then(() => undefined);
	}

	private kill(): void {
		const p = this.proc;
		if (!p) return;
		this.proc = undefined;
		this.ready = undefined;
		p.kill();
		for (const [id, x] of this.pending) {
			clearTimeout(x.timer);
			x.reject(new Error("SymPy helper restarted"));
			this.pending.delete(id);
		}
	}

	private send(req: Record<string, unknown>, timeoutMs: number, proc = this.proc): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			if (!proc) return reject(new Error("SymPy helper not running"));
			const id = this.nextId++;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new TimeoutError());
				// A stuck simplify can't be interrupted: restart the process.
				if (this.proc === proc) this.kill();
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			proc.stdin.write(`${JSON.stringify({ ...req, id })}\n`);
		});
	}

	async request(req: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
		if (!this.proc || !this.ready) {
			this.ready = this.start();
			this.ready.catch(() => this.kill());
		}
		await this.ready;
		return this.send(req, timeoutMs);
	}
}

class TimeoutError extends Error {
	constructor() {
		super("timeout");
	}
}

const helper = new SympyHelper();

/** The spec's variable names that a card part sends back with its preview requests (expression specs only). */
export const previewVars = (spec: AnswerSpec): { vars?: string[] } => (spec.type === "expression" && spec.vars?.length ? { vars: spec.vars } : {});

/**
 * LaTeX preview of a calculator-style answer, or a parse error (null latex for type text).
 * vars: the expression spec's variable names, parsed as plain symbols like in the check (so `gamma` isn't SymPy's Γ function).
 */
export async function previewAnswer(type: AnswerType, text: string, spec?: AnswerSpec, vars?: string[]): Promise<{ latex: string | null } | { error: string }> {
	try {
		const r = await helper.request({ op: "preview", type, text, spec, ...(vars?.length ? { vars } : {}) }, PREVIEW_TIMEOUT_MS);
		if (typeof r.error === "string") return { error: r.error };
		return { latex: (r.latex as string | null) ?? null };
	} catch (err) {
		return { error: err instanceof TimeoutError ? "Förhandsvisningen tog för lång tid." : `SymPy: ${(err as Error).message}` };
	}
}

/** Check that the key of a spec parses (LaTeX of the key, or an error for the model). */
export async function validateSpec(spec: AnswerSpec): Promise<{ latex: string | null } | { error: string }> {
	try {
		const r = await helper.request({ op: "validate", spec }, CHECK_TIMEOUT_MS);
		if (typeof r.error === "string") return { error: r.error };
		return { latex: (r.latex as string | null) ?? null };
	} catch (err) {
		return { error: err instanceof TimeoutError ? "SymPy timed out validating the key." : `SymPy helper unavailable: ${(err as Error).message}` };
	}
}

/** Check an answer against a spec. Timeouts and helper failures are "undecided" (the AI judges). */
export async function checkAnswer(spec: AnswerSpec, answer: string): Promise<CheckResult> {
	if (spec.type === "text") return { result: "undecided", note: "fritt svar, bedöms av AI" };
	try {
		const r = await helper.request({ op: "check", spec, answer }, CHECK_TIMEOUT_MS);
		const result = r.result;
		if (result === "correct" || result === "incorrect" || result === "undecided") return { result, note: String(r.note ?? "") };
		return { result: "undecided", note: String(r.error ?? "okänt svar från SymPy") };
	} catch (err) {
		return { result: "undecided", note: err instanceof TimeoutError ? "SymPy: tidsgränsen (5 s) nåddes" : `SymPy otillgänglig: ${(err as Error).message}` };
	}
}
