/** WebSocket protocol between web app and Engine server. Shared by both (type-only). */

export interface ImageAttachment {
	/** base64 without data: prefix */
	data: string;
	mimeType: string;
}

export type ClientMessage =
	| { type: "start"; agent: string }
	| { type: "prompt"; text: string; images: ImageAttachment[] }
	| { type: "abort" };

export type SyncState = "synced" | "pending" | "syncing" | "warning";

export type ServerMessage =
	| { type: "started"; agent: string; model: string; thinking: string; tools: string[] }
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_start"; id: string; name: string; args: unknown }
	| { type: "tool_end"; id: string; name: string; isError: boolean; result: string }
	/** problems: list of agent definition problems (missing note, unknown tool/skill, …) */
	| { type: "error"; message: string; problems?: string[] }
	/** The run is finished and pi will not continue automatically. */
	| { type: "done"; aborted: boolean }
	| { type: "sync"; state: SyncState; message?: string };
