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
 * calibrate → Quizzer ("Kalibrera …"), teach → Teacher ("Undervisa …"), drill → Driller ("Drilla …").
 */
export type SessionSeed =
	| { kind: "calibrate" | "teach"; subject: string; topic: string }
	/** items: item ids. teaching_run_id: started from the Teacher's item-done box (the drill run is linked to it). */
	| { kind: "drill"; subject: string; items: string[]; difficulty: DrillDifficulty; teaching_run_id?: string };

export type ClientMessage =
	| { type: "start"; agent: string; seed?: SessionSeed }
	/**
	 * Switch role within the current chat (Teacher ⇄ Driller): a divider (context_reset), then a fresh session of
	 * the seed's role with its first prompt. Drilla (kind drill), Nästa item / Tillbaka till Teachern (kind teach). Only when idle.
	 */
	| { type: "switch"; seed: SessionSeed }
	/** Reopen a saved chat; agent = fallback role for a new chat if the saved chat no longer exists. */
	| { type: "resume"; chat: string; agent: string }
	/**
	 * files: vault paths of attachments stored via POST /api/upload (roles with uploads: material).
	 * display_files: attachment names as shown on the user bubble (saved in the chat transcript).
	 */
	| { type: "prompt"; text: string; images: ImageAttachment[]; files?: string[]; display_files?: string[] }
	| { type: "abort" }
	/** Driller chats: "Nästa uppgift" at this level (the server composes the prompt). */
	| { type: "drill_next"; difficulty: DrillDifficulty }
	| { type: "jobs_start" }
	| { type: "jobs_pause" }
	| { type: "job_retry"; id: string }
	/** Answer to an open MCQ card. answer_index null = "Vet inte"; confidence null = "Vet inte" or no slider. */
	| ({ type: "mcq_answer"; id: string } & McqAnswer)
	/** Answer to an open exercise card. answers null = "Vet inte" (whole card); a null element = an empty part. */
	| ({ type: "exercise_answer"; id: string } & ExerciseAnswer)
	/** Live preview of an exercise answer (rendered by SymPy). */
	| { type: "preview_request"; id: string; answer_type: ExerciseAnswerType; text: string }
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
}

export interface McqAnswer {
	answer_index: number | null;
	confidence: number | null;
	/** Thoughtbox text (spoken or typed reasoning); null = none. */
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
	/** 1+ answer fields; label is null for a single part. */
	parts: { label: string | null; answer_type: ExerciseAnswerType }[];
	/** What the exercise would be worth on the course exam (shown on the card). */
	points: number;
}

export interface ExerciseAnswer {
	/** Calculator-style text per part; null = "Vet inte" (whole card); a null element = that part left empty. */
	answers: (string | null)[] | null;
	/** Thoughtbox text (spoken or typed reasoning); null = none. */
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

// ---------- speech-to-text (WebSocket /ws/stt, one socket = one recording) ----------

/** Browser → server: binary audio chunks (WebM/Opus), plus this text message to finish. */
export type SttClientMessage = { type: "stop" };

/** Server → browser. closed: Deepgram finished after stop (all finals sent). */
export type SttServerMessage =
	| { type: "transcript"; text: string; is_final: boolean }
	| { type: "closed" }
	| { type: "error"; message: string };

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

// ---------- saved chats (Plans/chat-persistence.md) ----------

/** One line of a chat's UI transcript (.sessions/chats/<id>.events.jsonl). */
export type ChatEvent =
	| { kind: "server"; msg: ServerMessage }
	| { kind: "user"; text: string; images: ImageAttachment[]; files: string[] }
	| { kind: "mcq_answer"; id: string; answer: McqAnswer }
	| { kind: "exercise_answer"; id: string; answer: ExerciseAnswer };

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
	/** Replay of a resumed chat's transcript. interrupted: the last turn never finished. */
	| { type: "history"; events: ChatEvent[]; interrupted: boolean }
	/** The chat got its files (first prompt): the client remembers the id for auto-resume. */
	| { type: "chat_saved"; chat_id: string }
	/** Another tab resumed this chat: this connection's chat was closed. */
	| { type: "chat_taken_over" }
	/** This connection's chat was deleted (Chattar panel). */
	| { type: "chat_deleted" }
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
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
	| ({ type: "mcq_result"; id: string } & McqResult)
	/** Teacher exercise card: the server waits for exercise_answer. */
	| ({ type: "exercise" } & ExerciseCard)
	| ({ type: "exercise_result"; id: string } & ExerciseResult)
	/** Answer preview: LaTeX (null for type text) or a parse error. */
	| { type: "preview"; id: string; latex: string | null; error?: string }
	/** The chat continues in a fresh session (switch: next item, drill, back to the Teacher); earlier messages are no longer in context. */
	| { type: "context_reset"; label: string }
	/** Mastery/progress/difficulties/graph changed: refetch the course graph (subject omitted = any). */
	| { type: "graph_changed"; subject?: string }
	/** Pause reminder state (on connect and on every change): answered points since max(now − 1 h, taken_at). */
	| { type: "pause"; threshold: number; taken_at: string | null; entries: { at: string; points: number }[] };

/** GET /api/jobs: the latest import with its jobs (jobs panel). */
export interface JobListEntry {
	id: string;
	kind: "document" | "graph";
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
