/** WebSocket protocol between web app and Engine server. Shared by both (type-only). */

export interface ImageAttachment {
	/** base64 without data: prefix */
	data: string;
	mimeType: string;
}

/** Drill difficulty (DB key); shown as Lätt / Medium / Svår / Tenta. */
export type DrillDifficulty = "easy" | "medium" | "hard" | "exam";

/**
 * Seeded start from the course graph: the server picks the role and sends the first prompt itself.
 * calibrate → Quizzer ("Kalibrera …"), teach → Teacher ("Undervisa …"), drill → Driller ("Drilla …"),
 * tenta → Grader ("Tenta: …", the Teacher's tenta check), mock → Grader ("Provtenta [<run id>]").
 */
export type SessionSeed =
	| { kind: "calibrate" | "teach"; subject: string; topic: string }
	/** items: item ids. teaching_run_id: started from the Teacher's item-done box (the drill run is linked to it). */
	| { kind: "drill"; subject: string; items: string[]; difficulty: DrillDifficulty; teaching_run_id?: string }
	/** Till tentan: the Grader's tenta check after the topic's last item (Archive/grader.md §2.1). */
	| { kind: "tenta"; subject: string; topic: string; teaching_run_id: string }
	/** Provtenta: a mock exam run created by POST /api/mock (Archive/grader.md §2.2). */
	| { kind: "mock"; grading_run_id: string }
	/** Memorera hand-in → Grader ("Kort: <item> – <prompt> [<card id>]"); only via card_submit (with the photos). */
	| { kind: "card"; card_id: string }
	/** Memorera "Fel i kortet" → CardMaker ("Fel i kortet [<card id>]"). */
	| { kind: "card_fix"; card_id: string };

/** What a phone upload token (QR) feeds: the composer, one problem of a tenta card, or a mock (the phone page picks the problem). */
export type PhoneTarget =
	| { kind: "composer" }
	| { kind: "card"; id: string; problem: number }
	| { kind: "mock"; run_id: string }
	/** A Memorera write card's photo area. */
	| { kind: "memorize_card"; card_id: string };

/** Sandbox only (Archive/sandbox-plan.md): the chat's model. claude = the agent's model: from Agent/*.md; puppet = the AI in the terminal. */
export type ModelChoice = "claude" | "puppet";

/** Sandbox prototype block (puppet reply): free HTML in a sandboxed frame, or a playground component by name. */
export type PrototypeBlock = { title: string; html: string } | { title: string; component: string; props: Record<string, unknown> };

export type ClientMessage =
	/** model: sandbox only (default claude). */
	| { type: "start"; agent: string; seed?: SessionSeed; model?: ModelChoice }
	/** Sandbox only: switch the open chat's model (only when idle); answered with model_set. */
	| { type: "set_model"; model: ModelChoice }
	/**
	 * Switch role within the current chat (Teacher ⇄ Driller): a divider (context_reset), then a fresh session of
	 * the seed's role with its first prompt. Drilla (kind drill), Nästa item / Tillbaka till Teachern (kind teach). Only when idle.
	 */
	| { type: "switch"; seed: SessionSeed }
	/** Answer to an open tenta card (ask_written): per problem the photos, or null = "Vet inte". */
	| ({ type: "written_answer"; id: string } & WrittenAnswer)
	/** Provtenta "Lämna in": the photos per problem (exam problem number). */
	| { type: "mock_submit"; run_id: string; problems: { number: number; images: ImageAttachment[] }[] }
	/** Memorera "Lämna in för rättning": a fresh Grader chat grades the photos of a write card. */
	| { type: "card_submit"; card_id: string; images: ImageAttachment[] }
	/** QR for the phone upload page (answered with phone_token). */
	| { type: "phone_token_request"; target: PhoneTarget }
	/** Reopen a saved chat; agent = fallback role for a new chat if the saved chat no longer exists. */
	| { type: "resume"; chat: string; agent: string; model?: ModelChoice }
	/**
	 * files: vault paths of attachments stored via POST /api/upload (roles with uploads: material).
	 * display_files: attachment names as shown on the user bubble (saved in the chat transcript).
	 */
	| { type: "prompt"; text: string; images: ImageAttachment[]; files?: string[]; display_files?: string[] }
	| { type: "abort" }
	/** Driller chats: "Nästa uppgift" at this level (the server composes the prompt). */
	| { type: "drill_next"; difficulty: DrillDifficulty }
	/** Teacher chats: Testa mig (start förståelse) / Fortsätt (next card), as a fixed prompt. Only when idle. */
	| { type: "teach_next"; action: "test" | "continue" }
	| { type: "jobs_start" }
	| { type: "jobs_pause" }
	| { type: "job_retry"; id: string }
	/** Answer to an open MCQ card. answer_index null = "Vet inte"; confidence null = "Vet inte" or no slider. */
	| ({ type: "mcq_answer"; id: string } & McqAnswer)
	/** Answer to an open exercise card. answers null = "Vet inte" (whole card); a null element = an empty part. */
	| ({ type: "exercise_answer"; id: string } & ExerciseAnswer)
	/** Worked example: the Förklara pause's explanation (step 1-based); judged by the Teacher in a hidden turn (queued while busy). */
	| { type: "example_explain"; example_id: string; step: number; text: string }
	/** Worked example: a quick choice (option index) or Hoppa över on a pause; saved, no turn (a hidden line before the next prompt). */
	| { type: "example_event"; example_id: string; step: number; choice?: number; skipped?: boolean }
	/** Worked example: Fråga om steget (answered by a side session with the Teacher's context; one at a time per example). */
	| { type: "example_question"; example_id: string; step: number; text: string }
	/** Answer to a waiting follow-up question in a feedback box (id = the give_feedback call); text null = Hoppa över. */
	| { type: "follow_up_answer"; id: string; text: string | null }
	/** Live preview of an exercise answer: text = the field's LaTeX, converted to SymPy syntax and rendered by SymPy ("Tolkat som:"). */
	| { type: "preview_request"; id: string; answer_type: ExerciseAnswerType; text: string; vars?: string[] }
	/** Pause reminder: threshold in points per hour (integer ≥ 1). */
	| { type: "pause_set_threshold"; threshold: number }
	/** "Jag har tagit en paus": resets the count. */
	| { type: "pause_taken" };

/** Quizzer card shown to the user (item/level and key are not sent until answered). */
export interface McqCard {
	id: string;
	question: string;
	options: string[];
	/** Show the confidence slider (Quizzer only). */
	confidence: boolean;
	/** What the question would be worth on the course exam (shown on the card). */
	points: number;
	/** Drill cards only: the card's level (shown as a chip). */
	difficulty?: DrillDifficulty;
}

export interface McqAnswer {
	answer_index: number | null;
	confidence: number | null;
	/** Thoughtbox text (typed reasoning); null = none. */
	thoughts: string | null;
}

/** Shown on the card after answering. */
export interface McqResult {
	correct_index: number;
	explanation: string;
	/** Item name. */
	item: string;
	level: 1 | 2 | 3;
}

/** Answer types of exercise cards (checked by the SymPy helper; text = judged by the AI). */
export type ExerciseAnswerType = "expression" | "ode" | "tuple" | "set" | "limit" | "interval" | "text";

/** Teacher exercise card (the key and solution are not sent until answered). */
export interface ExerciseCard {
	id: string;
	problem: string;
	/** 1+ answer fields; label is null for a single part. vars: the expression spec's variable names (for the preview). */
	parts: { label: string | null; answer_type: ExerciseAnswerType; vars?: string[] }[];
	/** What the exercise would be worth on the course exam (shown on the card). */
	points: number;
	/** Drill cards only: the card's level (shown as a chip). */
	difficulty?: DrillDifficulty;
}

export interface ExerciseAnswer {
	/** LaTeX per part (from the math fields; "dne" = Existerar ej); text parts are Markdown. null = "Vet inte" (whole card); a null element = that part left empty. */
	answers: (string | null)[] | null;
	/** Thoughtbox text (typed reasoning); null = none. */
	thoughts: string | null;
}

/** One part's result on the card (dontknow = left empty; pending = "Rättas…" until the Teacher judges). */
export interface ExerciseResultPart {
	label: string | null;
	answer_display: string;
	answer: string | null;
	status: "correct" | "incorrect" | "dontknow" | "pending";
	checked_by: "sympy" | "ai" | null;
	note: string | null;
}

/** Shown on the card after answering (pending = some part is "Rättas…" until the Teacher judges). */
export interface ExerciseResult {
	status: "correct" | "partial" | "incorrect" | "dontknow" | "pending";
	parts: ExerciseResultPart[];
	solution: string;
	/** Item name. */
	item: string;
}

// ---------- feedback box (give_feedback, Archive/conversation-flow-plan.md) ----------

/** The follow-up question of a feedback box. waiting: the answer field is open. */
export interface FollowUpView {
	question: string;
	state: "waiting" | "answered" | "skipped" | "next" | "aborted";
	/** answered: the user's answer (Markdown + LaTeX). */
	answer?: string;
}

export interface FeedbackBox {
	id: string;
	attempt_id: string;
	/** Swedish Markdown + LaTeX. */
	comment: string;
	/** Judgement changes (shown as ↻ lines), or null. */
	rejudge: string[] | null;
	follow_up: FollowUpView | null;
	/** Drill attempts: the recommended next level (preselected in the drill bar) and why. */
	next_difficulty?: DrillDifficulty;
	reason?: string;
	/** Teaching attempts: the box ends with Fortsätt. */
	continue_button: boolean;
}

// ---------- worked examples (show_example, Archive/worked-examples-plan.md) ----------

/** A board line: display LaTeX, a prose note (Markdown + $…$), or two columns (a cell starting with "!" is prose). */
export type ExampleLine = string | { note: string } | { cols: [string, string] };

/** A pause in a step: free-text explanation (judged by the Teacher) or a quick choice (exactly one correct option). */
export type ExamplePause =
	| { kind: "explain"; prompt: string }
	| { kind: "choice"; prompt: string; options: { text: string; correct: boolean; explanation: string }[] };

export interface ExampleStep {
	/** Subgoal label (Markdown + $…$). */
	label: string;
	lines: ExampleLine[];
	/** The Varför? box (Markdown + $…$). */
	why: string;
	/** A section heading before this step (e.g. "Varför behövs villkoren?"). */
	section?: string;
	pause?: ExamplePause;
}

/** What the Teacher wrote (show_example's args without run and item; stored as worked_examples.content). */
export interface ExampleContent {
	title: string;
	/** Markdown + LaTeX. */
	task: string;
	kind: "method" | "theorem" | "definition";
	/** Two column headings (definitions: example / non-example). */
	columns?: [string, string];
	steps: ExampleStep[];
}

/** The user's state of one step (worked_examples.state[i]). */
export interface ExampleStepState {
	/** Förklara pause: the user's explanation (Markdown + $…$). */
	pause_answer?: string;
	verdict?: "rätt" | "delvis" | "fel";
	feedback?: string;
	skipped?: boolean;
	/** Quick choice: the chosen option's index. */
	choice?: number;
	/**
	 * Förklara pause sent and not judged yet: queued = waits for the running turn to end; reading = the Teacher's hidden
	 * turn runs. Cleared with the verdict, or when the turn ends without one (the pause is open again).
	 */
	pending?: "queued" | "reading";
	/** Fråga om steget: questions and answers (pending: the side session is answering; a is "" meanwhile). */
	questions: { q: string; a: string; pending?: boolean }[];
}

/** The player's data: the content, the item name, and the per-step state. id = worked_examples.id. */
export interface ExampleView extends ExampleContent {
	id: string;
	/** The show_example call that showed it (the placeholder it replaces). */
	tool_call_id: string;
	item: string;
	state: ExampleStepState[];
}

// ---------- Grader (Archive/grader.md) ----------

/** One problem on a tenta card or a mock card. */
export interface WrittenProblem {
	/** Real exam problem: exam id + number; null for a generated problem. */
	exam_id: string | null;
	number: number | null;
	/** e.g. "Tenta 2017-04-11 · uppgift 3" or "Genererad uppgift". */
	label: string;
	stem: string | null;
	parts: { part: string | null; points: number | null; text: string; text_original: string | null }[];
	points: number;
	generated: boolean;
	/** Figure page of the exam document (GET /api/exam-page), when the problem has a figure. */
	figure: { exam_id: string; page: number } | null;
}

/** Tenta card (ask_written): the server waits for written_answer. */
export interface WrittenCard {
	id: string;
	run_id: string;
	problems: WrittenProblem[];
}

export interface WrittenAnswer {
	/** Per problem (card order): the photos, or null = "Vet inte". */
	problems: { images: ImageAttachment[] | null }[];
}

/** grade_problem details: the result card. */
export interface GradingResultData {
	graded_id: string;
	run_id: string;
	kind: "tenta_check" | "mock" | "free" | "card";
	title: string;
	points: number;
	max_points: number;
	parts: { part: string | null; points: number; max_points: number; comment: string }[];
	feedback: string | null;
	unclear: string[];
	/** null = nothing handed in ("Vet inte"). */
	transcription: string | null;
	/** Official solution (real problems) or the generated key; null when there is none. */
	solution: string | null;
	generated: boolean;
	items: string[];
	regraded: boolean;
}

/** grade_card details: the result card in the chat, read by the Memorera card pane (proposal, verdict). */
export interface CardGradingData extends GradingResultData {
	kind: "card";
	card_id: string;
	/** 1 Igen · 2 Svårt · 3 Bra · 4 Lätt */
	proposed_rating: 1 | 2 | 3 | 4;
	/** First line of the comment (the verdict). */
	verdict: string;
}

// ---------- Memorera (Archive/memorera.md, REST /api/memorize/*) ----------

export type CardKind = "definition" | "statement" | "proof_steps" | "proof" | "formula" | "method";
/** Filter groups: Definitioner / Satser / Bevis / Formler & metoder. */
export type KindGroup = "definition" | "statement" | "proof" | "formula";

export interface MemorizeSettings {
	/** Course codes. */
	courses: string[];
	/** Topic ids; null = all topics of the courses. */
	topics: string[] | null;
	kinds: KindGroup[];
	taught_only: boolean;
	new_per_day: number;
	retention: number;
	/** Ticked card group ids (Archive/card-groups.md); their cards are OR'ed with the normal filter. */
	groups: string[];
	/** "Använd vanliga filtret": false = only the ticked groups (the other choices are kept). */
	use_filter: boolean;
	/** The scheduler driving the queue (Archive/sm2-switch.md); both update on every review. */
	scheduler: "sm2" | "fsrs";
}

/** A card group (Archive/card-groups.md) with its card count. */
export interface CardGroupInfo {
	id: string;
	name: string;
	cards: number;
}

/** A card as sent to the page. */
export interface MemorizeCardView {
	id: string;
	kind: CardKind;
	kind_sv: string;
	/** "<topic> · <item> · <source> · nytt kort" */
	caption: string;
	prompt: string;
	answer: string;
	reference: string | null;
	source: string | null;
	write: boolean;
	points: number;
	isNew: boolean;
	/** SymPy fields (null = self-graded or write card). */
	check: { label: string | null; answer_type: ExerciseAnswerType; vars?: string[] }[] | null;
	/** Wait per grade 1–4, e.g. "1 min", "3 d". */
	waits: Record<1 | 2 | 3 | 4, string>;
	item: string;
	topic: string;
	/** Ids of the groups the card is in (the Grupper button). */
	groups: string[];
}

export interface MemorizeState {
	settings: MemorizeSettings;
	counts: { due: number; new_left: number; learned: number; total: number; locked: number; paused: number; paused_all: number };
	card: MemorizeCardView | null;
	/** Done state (no card now). */
	done: { next_in: string | null; locked: number; raise_limit: boolean; paused: number } | null;
	fsrs_note: string;
	/** The last fitting failed (shown on the page). */
	fsrs_error: string | null;
}

export interface MemorizeOverview {
	horizon: number;
	days: string[];
	forecast: { day: string; counts: Partial<Record<KindGroup, number>> }[];
	/** Scheduled cards beyond the horizon. */
	later: number;
	exams: { day: string; course: string }[];
	/** New-card plan per course: when all new cards are introduced vs the next exam. */
	plan: { course: string; fresh: number; done_day: string | null; exam: string | null; ok: boolean; never: boolean }[];
	per_day: number;
	list: { id: string; prompt: string; kind: string; topic: string; item: string; status: string }[];
}

export interface MemorizeFilters {
	courses: { code: string; name: string | null; cards: number }[];
	topics: { id: string; name: string; course: string; cards: number }[];
	kinds: { key: KindGroup; label: string; cards: number }[];
	/** All card groups, sorted by name. */
	groups: CardGroupInfo[];
}

/** POST /api/memorize/check. */
export interface MemorizeCheckResult {
	result: "correct" | "incorrect" | "undecided";
	parts: { result: "correct" | "incorrect" | "undecided"; note: string }[];
}

/** finish_grading details: the grading summary box. */
export interface GradingSummaryData {
	run_id: string;
	kind: "tenta_check" | "mock" | "free" | "card";
	subject: string;
	/** tenta_check: the topic (Tillbaka till Teachern). */
	topic: string | null;
	score: number;
	max_points: number;
	grade_estimate: string | null;
	/** mock: time used and the allowed time (seconds). */
	elapsed_s: number | null;
	duration_s: number | null;
}

/** show_mock details: the mock card (live state from GET /api/mock/:id). */
export interface MockCardData {
	run_id: string;
	subject: string;
	exam_label: string;
	aids: string | null;
	problems: WrittenProblem[];
}

/** GET /api/mock/:id: the mock's live state. now = server time (clock skew). */
export interface MockState {
	id: string;
	status: "active" | "writing" | "submitted" | "finished";
	duration_s: number;
	elapsed_s: number;
	timer_started_at: string | null;
	writing_ended_at: string | null;
	now: string;
}

/** GET /api/mock?subject=: the Provtenta panel. */
export interface MockPanelData {
	subject: string;
	/** Exam length from exam_info.format ("N timmar"); null = couldn't parse it (the panel asks). */
	exam_length_s: number | null;
	exams: {
		id: string;
		label: string;
		date: string | null;
		total_points: number;
		problems: {
			number: number;
			points: number;
			items: string[];
			/** No tagged item of the course: "ingår ej?" (unchecked by default). */
			outside: boolean;
			/** Earlier mock gradings of this problem. */
			done: { points: number; max_points: number; date: string }[];
		}[];
	}[];
	mocks: {
		id: string;
		exam_label: string;
		status: "active" | "writing" | "submitted" | "finished";
		problem_numbers: number[] | null;
		started_at: string;
		finished_at: string | null;
		score: number | null;
		max_points: number | null;
		grade_estimate: string | null;
	}[];
}

// ---------- course graph (GET /api/course-graph) ----------

export type NodeStatus = "not_started" | "calibrated" | "in_progress" | "done";
export type LevelValue = "yes" | "inferred" | "no" | "untested";

export interface CourseGraphNode {
	id: string;
	name: string;
	/** start = the course's outside prerequisites (topics with only prerequisite-role items). */
	layer: "course" | "start";
	items: { id: string; name: string; kind: string; levels: LevelValue[]; difficulties: { id: string; text: string; date: string }[] }[];
	status: NodeStatus;
	done: boolean;
	/** Not done, and every prerequisite node (ignoring broken edges) is done. */
	available: boolean;
	/** Share of items reached (tested + inferred) per level 1–3. */
	mastery: [number, number, number];
	weeks: number[];
	/** Exam points / parts of distinct exam problems tagged with the node's items (all exams). */
	points: number;
	parts: number;
	openDifficulties: number;
	/** Latest finished calibration. */
	calibration: { date: string; summary: string | null } | null;
	calibrationActive: boolean;
	/** Active teaching run, else the latest finished one. */
	teaching: { status: "active" | "finished"; outcome: "done" | "stopped" | null; date: string; summary: string | null; planDone: number; planTotal: number } | null;
	/** Vault path of the topic note. */
	notePath: string | null;
}

export interface CourseGraphEdge {
	/** Prerequisite topic. */
	from: string;
	to: string;
	/** Number of item → prerequisite links behind the edge. */
	weight: number;
	/** Cycle-breaking edge: drawn dashed, ignored for availability. */
	broken: boolean;
	links: { item: string; prerequisite: string }[];
}

export interface CourseGraph {
	subject: string;
	/** Vault folder name (obsidian://open?vault=…). */
	vault: string;
	nodes: CourseGraphNode[];
	edges: CourseGraphEdge[];
}

export type SyncState = "synced" | "pending" | "syncing" | "warning";

export interface JobsStateMessage {
	running: number;
	queued: number;
	failed: number;
	paused: boolean;
	current?: { id: string; title: string; import_id: string; started_at: string | null };
}

// ---------- saved chats (Archive/chat-persistence.md) ----------

/** One line of a chat's UI transcript (.sessions/chats/<id>.events.jsonl). */
export type ChatEvent =
	| { kind: "server"; msg: ServerMessage }
	| { kind: "user"; text: string; images: ImageAttachment[]; files: string[] }
	| { kind: "mcq_answer"; id: string; answer: McqAnswer }
	| { kind: "exercise_answer"; id: string; answer: ExerciseAnswer }
	| { kind: "written_answer"; id: string; answer: WrittenAnswer }
	/** text null = Hoppa över. */
	| { kind: "follow_up_answer"; id: string; text: string | null }
	/** Worked examples: a hidden line queued for the next prompt (quick choice, skip, step-question trace); not shown. */
	| { kind: "example_line"; text: string }
	/** The queued example lines went out with a prompt. */
	| { kind: "example_lines_sent" };

/**
 * A saved chat that is busy (Archive/chat-runtime-plan.md): working = the agent is busy without an open card;
 * waiting = an open card waits for you (also a chat with saved cards on disk after a restart). Idle chats are not listed.
 */
export interface ChatStatus {
	id: string;
	title: string;
	/** Role at chat start (as in ChatSummary). */
	agent: string;
	state: "working" | "waiting";
}

/** GET /api/chats entry. */
export interface ChatSummary {
	id: string;
	/** Role at chat start. */
	agent: string;
	title: string;
	created_at: string;
	updated_at: string;
}

export type ServerMessage =
	/**
	 * auto_prompt: the server sends this first prompt itself (seeded start or fresh session); shown as a small system line.
	 * chat_id: the saved chat (null until it has its first prompt). resumed: a saved chat was reopened (history follows).
	 */
	| { type: "started"; agent: string; model: string; thinking: string; tools: string[]; uploads?: "material"; auto_prompt?: string; chat_id: string | null; resumed?: boolean }
	/** A prompt the server sent by itself in a running chat (drill_next); shown as a small system line. */
	| { type: "auto_prompt"; text: string }
	/**
	 * Replay of a resumed chat's transcript. interrupted: the last turn never finished. restored: ids of the open cards
	 * that were restored and can be answered (Archive/card-restore.md); they stay open, no notice. running: the tab joined
	 * a chat whose turn is live (Archive/chat-runtime-plan.md): restored then lists every open card, they stay open, the
	 * tab shows Stop, and the live stream follows.
	 */
	| { type: "history"; events: ChatEvent[]; interrupted: boolean; restored?: string[]; running?: boolean }
	/** The chat got its files (first prompt): the client remembers the id for auto-resume. */
	| { type: "chat_saved"; chat_id: string }
	/** The tab's chat was deleted (Chattar panel): the tab starts a new chat. */
	| { type: "chat_deleted" }
	/**
	 * A user message or card answer in the chat (the same event as in the transcript). A user message goes to the other
	 * tabs of the chat (the sender shows it already); a card answer to all (the server's answer is authoritative).
	 */
	| { type: "chat_event"; event: ChatEvent }
	/** This tab's action was refused because of the chat's state (another tab was first); a warning toast, never logged. */
	| { type: "refused"; text: string }
	/** The busy saved chats (on connect and on change): the header counter and the Chattar markers. */
	| { type: "chats_status"; chats: ChatStatus[] }
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
	/** A show_example call started streaming (its args are still being written): the "Skriver exempel…" placeholder. Not saved. */
	| { type: "tool_streaming"; id: string; name: string }
	/** details: the tool's structured details (e.g. subject/topic for the summary boxes). */
	| { type: "tool_end"; id: string; name: string; isError: boolean; result: string; details?: unknown }
	/** problems: list of agent definition problems (missing note, unknown tool/skill, …) */
	| { type: "error"; message: string; problems?: string[] }
	/** The run is finished and pi will not continue automatically. */
	| { type: "done"; aborted: boolean }
	| { type: "sync"; state: SyncState; message?: string }
	/** Job queue state (broadcast on change). */
	| ({ type: "jobs" } & JobsStateMessage)
	| { type: "toast"; text: string; level: "info" | "warning" | "error" }
	/** Final import report, posted to open Extractor chats. */
	| { type: "report"; subject: string; text: string }
	/** Quizzer card: the server waits for mcq_answer. */
	| ({ type: "mcq" } & McqCard)
	/** attempt_id: the stored attempt (re-judging by give_feedback sends a fresh result for the same card). */
	| ({ type: "mcq_result"; id: string; attempt_id?: string } & McqResult)
	/** Teacher exercise card: the server waits for exercise_answer. */
	| ({ type: "exercise" } & ExerciseCard)
	| ({ type: "exercise_result"; id: string; attempt_id?: string } & ExerciseResult)
	/** give_feedback: the feedback box under a card (id = the tool call id; Archive/conversation-flow-plan.md). */
	| ({ type: "feedback" } & FeedbackBox)
	/** The feedback box's follow-up question was answered / skipped / stopped. */
	| { type: "feedback_update"; id: string; follow_up: FollowUpView }
	/** show_example: the worked-example player (saved in the transcript; Archive/worked-examples-plan.md). */
	| ({ type: "example" } & ExampleView)
	/** A hidden Förklara turn started (no chat bubble; the tabs show the working indicator). */
	| { type: "example_turn"; id: string; step: number }
	/** A step of a worked example got a new state (step: 1-based, as "steg N" everywhere). */
	| { type: "example_update"; id: string; step: number; state: ExampleStepState }
	/** Tenta card (Grader): the server waits for written_answer. */
	| ({ type: "written" } & WrittenCard)
	/** QR for the phone upload page; url/qr_svg null with error when there is no LAN address. */
	| { type: "phone_token"; target: PhoneTarget; url: string | null; qr_svg: string | null; error?: string }
	/** Photos sent from the phone page (downscaled), for the token's target. */
	| { type: "phone_upload"; target: PhoneTarget; problem?: number; images: ImageAttachment[] }
	/** Answer preview: SymPy's interpretation as LaTeX (null for type text) or a parse error. */
	| { type: "preview"; id: string; latex: string | null; error?: string }
	/** The chat continues in a fresh session (switch: next item, drill, back to the Teacher); earlier messages are no longer in context. */
	| { type: "context_reset"; label: string }
	/** Mastery/progress/difficulties/graph changed: refetch the course graph (subject omitted = any). */
	| { type: "graph_changed"; subject?: string }
	/** Sandbox: the open chat's model changed (set_model); model as in started ("provider/id"). */
	| { type: "model_set"; model: string; thinking: string }
	/** Sandbox: a prototype block of a puppet reply (saved in the transcript). */
	| ({ type: "prototype"; id: string } & PrototypeBlock)
	/** Pause reminder state (on connect and on every change): answered points since max(now − 1 h, taken_at). */
	| { type: "pause"; threshold: number; taken_at: string | null; entries: { at: string; points: number }[] };

/** GET /api/jobs: the latest import with its jobs (jobs panel). */
export interface JobListEntry {
	id: string;
	kind: "document" | "graph" | "cards";
	title: string;
	status: "queued" | "running" | "done" | "failed" | "paused";
	error: string | null;
	attempts: number;
	started_at: string | null;
	finished_at: string | null;
}

export interface JobsOverview {
	state: JobsStateMessage;
	import?: {
		id: string;
		subject: string;
		status: "queued" | "running" | "done" | "failed";
		report: string | null;
		created_at: string;
		finished_at: string | null;
	};
	jobs: JobListEntry[];
}
