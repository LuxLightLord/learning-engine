/** WebSocket protocol between web app and Engine server. Shared by both (type-only). */

export interface ImageAttachment {
	/** base64 without data: prefix */
	data: string;
	mimeType: string;
}

export type ClientMessage =
	| { type: "start"; agent: string }
	/** files: vault paths of attachments stored via POST /api/upload (roles with uploads: material) */
	| { type: "prompt"; text: string; images: ImageAttachment[]; files?: string[] }
	| { type: "abort" }
	| { type: "jobs_start" }
	| { type: "jobs_pause" }
	| { type: "job_retry"; id: string }
	/** Answer to an open MCQ card. answer_index/confidence null = "Vet inte" (or flagged). */
	| { type: "mcq_answer"; id: string; answer_index: number | null; confidence: number | null; flag?: { comment: string } };

/** Quizzer card shown to the user (item/level and key are not sent until answered). */
export interface McqCard {
	id: string;
	question: string;
	options: string[];
}

export interface McqAnswer {
	answer_index: number | null;
	confidence: number | null;
	flag?: { comment: string };
}

/** Shown on the card after answering. */
export interface McqResult {
	correct_index: number;
	explanation: string;
	/** Item name. */
	item: string;
	level: 1 | 2 | 3;
	flagged: boolean;
}

export type SyncState = "synced" | "pending" | "syncing" | "warning";

export interface JobsStateMessage {
	running: number;
	queued: number;
	failed: number;
	paused: boolean;
	current?: { id: string; title: string; import_id: string; started_at: string | null };
}

export type ServerMessage =
	| { type: "started"; agent: string; model: string; thinking: string; tools: string[]; uploads?: "material" }
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
	| { type: "tool_end"; id: string; name: string; isError: boolean; result: string }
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
	| ({ type: "mcq_result"; id: string } & McqResult);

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
