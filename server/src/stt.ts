/**
 * Speech-to-text proxy (voice mode): one browser socket on /ws/stt = one recording. Audio chunks
 * (WebM/Opus from MediaRecorder) are forwarded to Deepgram's streaming API; transcripts come back as
 * SttServerMessage. The Deepgram key stays on the server.
 */
import WebSocket from "ws";
import { config } from "./config.ts";
import type { SttClientMessage, SttServerMessage } from "./protocol.ts";

const DEEPGRAM_URL =
	"wss://api.deepgram.com/v1/listen?model=nova-3&language=sv&interim_results=true&smart_format=true&punctuate=true&endpointing=300";
const DEBUG = process.env.STT_DEBUG === "1";
const debug = (...args: unknown[]) => {
	if (DEBUG) console.log("[stt]", ...args);
};

interface DeepgramResults {
	type: "Results";
	is_final?: boolean;
	channel?: { alternatives?: { transcript?: string }[] };
}

export function attachStt(browser: WebSocket): void {
	const send = (msg: SttServerMessage) => {
		if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(msg));
	};
	let finished = false;
	/** Report an error to the browser and close both sides. */
	const fail = (reason: string) => {
		if (finished) return;
		finished = true;
		debug("error:", reason);
		send({ type: "error", message: `Taligenkänningen avbröts: ${reason}` });
		browser.close();
		if (deepgram && deepgram.readyState !== WebSocket.CLOSED) deepgram.terminate();
	};

	if (!config.deepgramApiKey) {
		send({ type: "error", message: "DEEPGRAM_API_KEY saknas i Engine/.env" });
		browser.close();
		return;
	}

	const deepgram = new WebSocket(DEEPGRAM_URL, { headers: { Authorization: `Token ${config.deepgramApiKey}` } });
	/** Messages from the browser before Deepgram's socket is open. */
	const queue: (Buffer | string)[] = [];
	const toDeepgram = (data: Buffer | string) => {
		if (deepgram.readyState === WebSocket.OPEN) deepgram.send(data);
		else if (deepgram.readyState === WebSocket.CONNECTING) queue.push(data);
	};

	deepgram.on("open", () => {
		debug("deepgram open, flushing", queue.length);
		for (const m of queue.splice(0)) deepgram.send(m);
	});
	deepgram.on("unexpected-response", (_req, res) => {
		fail(`Deepgram svarade HTTP ${res.statusCode}${res.statusCode === 401 ? " (fel nyckel?)" : ""}`);
	});
	deepgram.on("message", (raw, isBinary) => {
		if (isBinary) return;
		let msg: { type?: string };
		try {
			msg = JSON.parse(raw.toString());
		} catch {
			return;
		}
		if (msg.type !== "Results") {
			debug("deepgram", msg.type);
			return;
		}
		const r = msg as DeepgramResults;
		const text = r.channel?.alternatives?.[0]?.transcript?.trim() ?? "";
		if (!text) return;
		debug(r.is_final ? "final:" : "interim:", text);
		send({ type: "transcript", text, is_final: !!r.is_final });
	});
	deepgram.on("error", (err) => fail(err.message || "anslutningen till Deepgram misslyckades"));
	deepgram.on("close", (code, reason) => {
		debug("deepgram closed", code, reason.toString());
		if (finished) return;
		if (code !== 1000) return fail(reason.toString() || `Deepgram stängde anslutningen (kod ${code})`);
		finished = true;
		send({ type: "closed" });
		browser.close();
	});

	browser.on("message", (raw, isBinary) => {
		if (isBinary) {
			toDeepgram(raw as Buffer);
			return;
		}
		let msg: SttClientMessage;
		try {
			msg = JSON.parse(raw.toString()) as SttClientMessage;
		} catch {
			return;
		}
		if (msg.type === "stop") {
			debug("stop");
			toDeepgram(JSON.stringify({ type: "CloseStream" }));
		}
	});
	// The browser closing first = cancel: drop the Deepgram stream.
	browser.on("close", () => {
		if (!finished) debug("browser closed (cancel)");
		finished = true;
		if (deepgram.readyState === WebSocket.OPEN || deepgram.readyState === WebSocket.CONNECTING) deepgram.terminate();
	});
}
