/**
 * The chat WebSocket (Archive/chat-runtime-plan.md): one Viewer per socket (a tab). It keeps the socket-level
 * subscriptions (sync, graph_changed, pause, jobs), answer previews and phone tokens (R7), and routes chat messages to
 * the ChatRuntime it shows (chats/runtime.ts). Leaving a chat never stops it; only Stop (and delete) ends a turn.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { config } from "./config.ts";
import type { ClientMessage, ExerciseAnswer, McqAnswer, ModelChoice, PhoneTarget, ServerMessage } from "./protocol.ts";
import { isUuid } from "./graph/store.ts";
import * as registry from "./chats/registry.ts";
import { type ChatRuntime, type ChatViewer, MAX_PHOTOS, Refused, SEED_AGENT, seedPrompt, validImages } from "./chats/runtime.ts";
import { onGraphChanged } from "./events.ts";
import { getPauseState, onPauseChanged, setThreshold, takePause } from "./pause.ts";
import { previewAnswer } from "./sympy/checker.ts";
import { latexToSympy } from "./sympy/latex.ts";
import { AgentLoadError } from "./vault/agents.ts";
import { getSyncStatus, onSyncStatus } from "./vault/sync.ts";
import { jobRunner } from "./jobs/runner.ts";
import { createPhoneToken, downscaleForModel, revokePhoneTokens } from "./phone.ts";
import { mockProblems, getMockRun } from "./grading/store.ts";
import { getCard } from "./memorize/store.ts";

/** A preview request's vars: plain identifiers only (they become SymPy symbols), anything else is ignored. */
const validVars = (x: unknown): string[] | undefined =>
	Array.isArray(x) ? x.filter((v): v is string => typeof v === "string" && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(v)).slice(0, 20) : undefined;

/** Sandbox only (Archive/sandbox-plan.md): a start/resume/set_model model choice; undefined = claude. */
function validModel(x: unknown): ModelChoice {
	if (x === undefined || x === "claude") return "claude";
	if (x !== "puppet") throw new Error(`Unknown model "${String(x)}" (claude | puppet).`);
	if (!config.sandbox) throw new Error("The model choice exists only in the sandbox.");
	return "puppet";
}

/** A chat was deleted (DELETE /api/chats/:id): its runtime is removed and its viewers start a new chat. */
export function chatDeleted(id: string): void {
	registry.chatDeleted(id);
}

/** Stop from Chattar (POST /api/chats/:id/stop); false = unknown chat. */
export function stopChat(id: string): Promise<boolean> {
	return registry.stop(id);
}

/** Requests that belong to the tab, not the chat: their errors go to this tab only. */
const VIEWER_LEVEL: ReadonlySet<ClientMessage["type"]> = new Set<ClientMessage["type"]>([
	"preview_request",
	"phone_token_request",
	"jobs_start",
	"jobs_pause",
	"job_retry",
	"pause_set_threshold",
	"pause_taken",
]);

class Viewer implements ChatViewer {
	/** The chat this tab shows (undefined before the first start/resume). */
	private runtime: ChatRuntime | undefined;

	constructor(private readonly ws: WebSocket) {
		const offSync = onSyncStatus((s) => this.send({ type: "sync", ...s }));
		const offGraph = onGraphChanged((subject) => this.send({ type: "graph_changed", ...(subject ? { subject } : {}) }));
		const offPause = onPauseChanged(() => void this.sendPause());
		void this.sendPause();
		this.send({ type: "sync", ...getSyncStatus() });
		const offJobs = jobRunner.subscribe({
			state: (s) => this.send({ type: "jobs", ...s }),
			toast: (text, level) => this.send({ type: "toast", text, level }),
			// Import reports go to the Extractor chats' runtimes.
			report: () => undefined,
		});
		void jobRunner.state().then((s) => this.send({ type: "jobs", ...s })).catch(() => undefined);
		registry.addViewer(this);
		ws.on("message", (raw) => void this.onMessage(raw.toString()));
		ws.on("close", () => {
			registry.removeViewer(this);
			offSync();
			offJobs();
			offGraph();
			offPause();
			this.leave(false);
		});
	}

	send(msg: ServerMessage): void {
		if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
	}

	/** The open chat (a disposed one counts as none). */
	private chat(): ChatRuntime {
		const rt = this.runtime;
		if (!rt || rt.disposed) throw new Error("No active chat. Start one first.");
		return rt;
	}

	/** Leave the shown chat: it keeps running (toast: the R10 notice). This tab's phone tokens end. */
	private leave(toast: boolean): void {
		const rt = this.runtime;
		this.runtime = undefined;
		revokePhoneTokens(this);
		if (rt) registry.leave(this, rt, toast);
	}

	/** A fresh private chat in this tab (New chat, the agent picker, a fallback). */
	private async startNew(agent: string, model: ModelChoice): Promise<void> {
		this.leave(true);
		const rt = registry.create(model, this);
		this.runtime = rt;
		await rt.start(agent);
	}

	/** Fresh pause-reminder state; a Supabase error becomes an error toast. */
	private async sendPause(): Promise<void> {
		try {
			this.send({ type: "pause", ...(await getPauseState()) });
		} catch (err) {
			this.send({ type: "toast", text: `Pauspåminnelse: ${(err as Error).message}`, level: "error" });
		}
	}

	/** Pause-reminder change from the client; a Supabase error becomes an error toast. */
	private async pauseAction(fn: () => Promise<void>): Promise<void> {
		try {
			await fn();
		} catch (err) {
			this.send({ type: "toast", text: `Pauspåminnelse: ${(err as Error).message}`, level: "error" });
		}
	}

	private async onMessage(raw: string): Promise<void> {
		let msg: ClientMessage;
		try {
			msg = JSON.parse(raw) as ClientMessage;
		} catch {
			this.send({ type: "error", message: "Invalid message" });
			return;
		}
		try {
			switch (msg.type) {
				case "start": {
					const model = validModel(msg.model);
					if (msg.seed?.kind === "card") throw new Error("A card hand-in starts with Lämna in för rättning (card_submit).");
					if (!msg.seed) {
						await this.startNew(msg.agent, model);
						break;
					}
					const { prompt, title } = await seedPrompt(msg.seed);
					this.leave(true);
					const rt = registry.create(model, this);
					this.runtime = rt;
					await rt.start(SEED_AGENT[msg.seed.kind], prompt, { title });
					break;
				}
				case "resume":
					await this.resume(msg.chat, msg.agent, validModel(msg.model));
					break;
				case "card_submit":
					await this.cardSubmit(msg.card_id, msg.images);
					break;
				case "switch":
					await this.chat().switchTo(msg.seed);
					break;
				case "drill_next":
					await this.chat().drillNext(msg.difficulty);
					break;
				case "teach_next":
					this.chat().teachNext(msg.action);
					break;
				case "set_model":
					await this.chat().setModel(validModel(msg.model));
					break;
				case "prompt":
					await this.chat().prompt(this, msg.text, msg.images ?? [], msg.files ?? [], msg.display_files ?? []);
					break;
				case "abort":
					await this.runtime?.abort();
					break;
				case "jobs_start":
					jobRunner.start();
					break;
				case "jobs_pause":
					jobRunner.pause();
					break;
				case "job_retry":
					await jobRunner.retry(msg.id);
					break;
				case "mcq_answer":
					this.chat().answerMcq(this, msg.id, { answer_index: msg.answer_index, confidence: msg.confidence, thoughts: msg.thoughts ?? null } satisfies McqAnswer);
					break;
				case "exercise_answer":
					if (msg.answers !== null && !(Array.isArray(msg.answers) && msg.answers.every((x) => x === null || typeof x === "string"))) {
						throw new Error("Invalid exercise answer (answers must be null or a list of texts).");
					}
					this.chat().answerExercise(this, msg.id, { answers: msg.answers, thoughts: msg.thoughts ?? null } satisfies ExerciseAnswer);
					break;
				case "follow_up_answer":
					if (msg.text !== null && (typeof msg.text !== "string" || !msg.text.trim())) throw new Error("Skriv ett svar eller tryck Hoppa över.");
					this.chat().answerFollowUp(this, msg.id, msg.text === null ? null : msg.text.trim());
					break;
				case "example_explain":
					await this.chat().exampleExplain(msg.example_id, msg.step, msg.text);
					break;
				case "example_question":
					await this.chat().exampleQuestion(msg.example_id, msg.step, msg.text);
					break;
				case "example_event":
					await this.chat().exampleEvent(msg.example_id, msg.step, msg.choice, msg.skipped);
					break;
				case "preview_request": {
					const r = await previewAnswer(msg.answer_type, latexToSympy(msg.answer_type, msg.text), undefined, validVars(msg.vars));
					this.send("error" in r ? { type: "preview", id: msg.id, latex: null, error: r.error } : { type: "preview", id: msg.id, latex: r.latex });
					break;
				}
				case "pause_set_threshold": {
					const n = msg.threshold;
					if (!Number.isInteger(n) || n < 1) {
						this.send({ type: "toast", text: "Pauspåminnelse: gränsen måste vara ett heltal ≥ 1.", level: "error" });
						break;
					}
					await this.pauseAction(() => setThreshold(n));
					break;
				}
				case "pause_taken":
					await this.pauseAction(takePause);
					break;
				case "written_answer":
					await this.chat().writtenAnswer(this, msg.id, msg.problems);
					break;
				case "mock_submit":
					await this.chat().mockSubmit(this, msg.run_id, msg.problems);
					break;
				case "phone_token_request":
					await this.phoneToken(msg.target);
					break;
			}
		} catch (err) {
			// The chat's state refused the action (someone else was first): only this tab, never logged (R16).
			if (err instanceof Refused) return this.send({ type: "refused", text: err.message });
			// Chat actions: logged and shown in every tab of the chat (as before); tab-level requests: this tab only.
			const chatLevel = !VIEWER_LEVEL.has(msg.type);
			const rt = chatLevel && this.runtime && !this.runtime.disposed ? this.runtime : undefined;
			const out: ServerMessage =
				err instanceof AgentLoadError
					? { type: "error", message: "Could not load agent", problems: err.problems }
					: { type: "error", message: (err as Error).message ?? String(err) };
			if (rt) rt.send(out);
			else this.send(out);
			// Let this tab leave the "running" state if the action never started a run.
			if ((msg.type === "prompt" || msg.type === "drill_next" || msg.type === "teach_next" || msg.type === "mock_submit" || msg.type === "card_submit") && !rt?.isBusy()) {
				this.send({ type: "done", aborted: false });
			}
		}
	}

	/** Open a saved chat: join its runtime (live), or reopen it from disk; a missing or unloadable chat starts a new one. */
	private async resume(chatId: string, fallbackAgent: string, model: ModelChoice): Promise<void> {
		const current = this.runtime;
		// The same chat again (e.g. Chattar on the open chat): a fresh snapshot, no leave toast.
		if (current && !current.disposed && current.id === chatId) {
			current.viewers.delete(this);
			await current.join(this);
			return;
		}
		this.leave(true);
		const r = registry.join(this, chatId, model);
		if (r.kind === "missing") {
			this.send({ type: "toast", text: "Chatten finns inte längre.", level: "warning" });
			await this.startNew(fallbackAgent, model);
			return;
		}
		if (r.kind === "load_error") {
			// The chat's role can't be loaded any more: show why, then start a new chat (plan: overview item 1).
			this.send({ type: "error", message: `Could not reopen the chat (agent ${r.role})`, problems: r.problems });
			await this.startNew(fallbackAgent === r.role ? "Extractor" : fallbackAgent, model);
			return;
		}
		this.runtime = r.rt;
		await r.ready;
	}

	/**
	 * Memorera "Lämna in för rättning" (Archive/memorera.md §2.3): a fresh Grader chat in this tab whose first prompt is
	 * "Kort: <item> – <prompt> [<card id>]" with the photos (downscaled like the mock's).
	 */
	private async cardSubmit(cardId: unknown, images: unknown): Promise<void> {
		if (typeof cardId !== "string" || !isUuid(cardId)) throw new Error("Invalid card id.");
		if (!validImages(images) || images.length === 0 || images.length > MAX_PHOTOS) throw new Error(`Lägg till 1–${MAX_PHOTOS} bilder.`);
		const card = await getCard(cardId);
		if (!card.write) throw new Error("Bara kort som skrivs på papper kan lämnas in.");
		const { prompt, title } = await seedPrompt({ kind: "card", card_id: card.id });
		const photos = await Promise.all(images.map(downscaleForModel));
		// No model field on card_submit: the model of the chat this tab showed (sandbox), else Claude.
		const model = this.runtime && !this.runtime.disposed ? this.runtime.model : "claude";
		this.leave(true);
		const rt = registry.create(model, this);
		this.runtime = rt;
		await rt.cardSubmit(this, prompt, title, photos);
	}

	/** A QR for the phone upload page; photos come back as phone_upload for the same target (this tab only, R7). */
	private async phoneToken(target: PhoneTarget): Promise<void> {
		let problems: number[] | null = null;
		if (target?.kind === "memorize_card") {
			if (typeof target.card_id !== "string" || !(await getCard(target.card_id)).write) throw new Error("Bara kort som skrivs på papper tar emot bilder.");
		} else if (target?.kind === "card") {
			if (!this.runtime || this.runtime.disposed || !this.runtime.isOpenCard(target.id, "written")) throw new Refused("Kortet besvarades redan i en annan flik.");
		} else if (target?.kind === "mock") {
			const run = await getMockRun(target.run_id);
			problems = (await mockProblems(run)).problems.map((p) => p.number);
		} else if (target?.kind !== "composer") throw new Error("Unknown upload target.");
		const r = await createPhoneToken(
			this,
			target,
			(images, problem) => this.send({ type: "phone_upload", target, ...(problem !== undefined ? { problem } : {}), images }),
			problems,
		);
		this.send("error" in r ? { type: "phone_token", target, url: null, qr_svg: null, error: r.error } : { type: "phone_token", target, url: r.url, qr_svg: r.qr_svg });
	}
}

/** The chat WebSocket's upgrade handler (/ws; other upgrade paths are rejected). index.ts routes upgrades here. */
export function createUpgradeHandler(): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
	const chat = new WebSocketServer({ noServer: true });
	chat.on("connection", (ws) => new Viewer(ws));
	return (req, socket, head) => {
		const { pathname } = new URL(req.url ?? "/", "http://localhost");
		if (pathname !== "/ws") return void socket.destroy();
		chat.handleUpgrade(req, socket, head, (ws) => chat.emit("connection", ws, req));
	};
}
