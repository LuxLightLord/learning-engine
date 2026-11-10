/**
 * Voice dictation (voice mode): one recording at a time (module-level singleton). The browser's mic
 * audio (MediaRecorder, WebM/Opus) streams over /ws/stt to the Engine server, which proxies it to
 * Deepgram. Final phrases are inserted into the target; the current (interim) phrase is in the state.
 */
import { useSyncExternalStore } from "react";
import type { SttClientMessage, SttServerMessage } from "../../server/src/protocol.ts";

/** A text field that receives dictated text. It keeps its own record of the insertions (useTextTarget). */
export interface DictationTarget {
	id: string;
	insert(text: string): void;
	undo(): void;
}

export type DictationStatus = "idle" | "starting" | "recording" | "stopping";

export interface DictationState {
	status: DictationStatus;
	/** Mic level 0–1 (meter). */
	level: number;
	/** The current, not yet final phrase. */
	interim: string;
	targetId: string | null;
}

type Notify = (text: string, level: "info" | "warning" | "error") => void;

const CHUNK_MS = 250;
const STOP_TIMEOUT_MS = 3000;
const METER_MS = 50;

let state: DictationState = { status: "idle", level: 0, interim: "", targetId: null };
const listeners = new Set<() => void>();
function setState(patch: Partial<DictationState>): void {
	state = { ...state, ...patch };
	for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => listeners.delete(l);
};

let notify: Notify = () => undefined;
/** Set by App: shows toasts (errors, the Alt+N notice). */
export function setDictationNotifier(fn: Notify): void {
	notify = fn;
}
export function dictationNotice(text: string, level: "info" | "warning" | "error" = "info"): void {
	notify(text, level);
}

export function useDictation(): DictationState {
	return useSyncExternalStore(subscribe, () => state);
}
export const getDictationState = (): DictationState => state;
/** Is a recording running (or starting/finishing) into this target? */
export const isRecordingInto = (id: string): boolean => state.status !== "idle" && state.targetId === id;

// ---------- open-card targets (Alt+M goes to the newest open card's Thoughtbox) ----------

const cardTargets: DictationTarget[] = [];
export function registerCardTarget(t: DictationTarget): () => void {
	cardTargets.push(t);
	return () => {
		const i = cardTargets.indexOf(t);
		if (i >= 0) cardTargets.splice(i, 1);
	};
}
export const openCardTarget = (): DictationTarget | undefined => cardTargets[cardTargets.length - 1];

// ---------- recording ----------

interface Session {
	id: number;
	target: DictationTarget;
	stopping: boolean;
	ws?: WebSocket;
	/** Audio chunks / stop message waiting for the socket to open. */
	queue: (Blob | string)[];
	stream?: MediaStream;
	recorder?: MediaRecorder;
	audio?: AudioContext;
	meter?: number;
	timeout?: number;
	done: Promise<void>;
	resolveDone: () => void;
}

let session: Session | undefined;
let recordingCounter = 0;
/** Id of the newest recording (not cleared when it ends): targets tie their insert records to it. */
export const lastRecordingId = (): number => recordingCounter;

function wsSend(s: Session, data: Blob | string): void {
	if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(data);
	else if (!s.ws || s.ws.readyState === WebSocket.CONNECTING) s.queue.push(data);
}

/** End a session and release everything (mic, meter, socket). Idempotent. */
function finish(s: Session): void {
	if (s.timeout) window.clearTimeout(s.timeout);
	if (s.meter) window.clearInterval(s.meter);
	if (s.recorder && s.recorder.state !== "inactive") {
		s.recorder.onstop = null;
		s.recorder.ondataavailable = null;
		s.recorder.stop();
	}
	s.stream?.getTracks().forEach((t) => t.stop());
	void s.audio?.close().catch(() => undefined);
	if (s.ws && s.ws.readyState !== WebSocket.CLOSED) {
		s.ws.onclose = null;
		s.ws.close();
	}
	s.resolveDone();
	if (session === s) {
		session = undefined;
		setState({ status: "idle", level: 0, interim: "", targetId: null });
	}
}

/** Start recording into a target. Another running recording is stopped first (P4). */
export async function start(target: DictationTarget): Promise<void> {
	if (session) {
		if (session.target.id === target.id) return;
		await stop();
	}
	let resolveDone!: () => void;
	const done = new Promise<void>((r) => (resolveDone = () => r()));
	const s: Session = { id: ++recordingCounter, target, stopping: false, queue: [], done, resolveDone };
	session = s;
	setState({ status: "starting", level: 0, interim: "", targetId: target.id });

	let stream: MediaStream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
	} catch (err) {
		const blocked = (err as DOMException).name === "NotAllowedError";
		if (session === s) notify(blocked ? "Mikrofonen är blockerad i webbläsaren" : `Mikrofonen kunde inte startas: ${(err as Error).message}`, "error");
		finish(s);
		return;
	}
	s.stream = stream;
	if (session !== s) {
		// Cancelled while waiting for the mic.
		finish(s);
		return;
	}

	const proto = location.protocol === "https:" ? "wss" : "ws";
	const ws = new WebSocket(`${proto}://${location.host}/ws/stt`);
	s.ws = ws;
	ws.onopen = () => {
		for (const m of s.queue.splice(0)) ws.send(m);
	};
	ws.onmessage = (ev) => {
		if (session !== s) return;
		let msg: SttServerMessage;
		try {
			msg = JSON.parse(ev.data as string) as SttServerMessage;
		} catch {
			return;
		}
		if (msg.type === "transcript") {
			if (msg.is_final) {
				s.target.insert(msg.text);
				setState({ interim: "" });
			} else setState({ interim: msg.text });
		} else if (msg.type === "closed") {
			finish(s);
		} else if (msg.type === "error") {
			notify(msg.message, "error");
			finish(s);
		}
	};
	ws.onclose = () => {
		if (session !== s) return;
		if (!s.stopping) notify("Taligenkänningen avbröts: anslutningen till servern stängdes", "error");
		finish(s);
	};

	const mimeType = "audio/webm;codecs=opus";
	const recorder = MediaRecorder.isTypeSupported(mimeType) ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
	s.recorder = recorder;
	recorder.ondataavailable = (ev) => {
		if (ev.data.size > 0) wsSend(s, ev.data);
	};
	// After stop(): the last chunk has been delivered (dataavailable fires before stop).
	recorder.onstop = () => {
		wsSend(s, JSON.stringify({ type: "stop" } satisfies SttClientMessage));
		stream.getTracks().forEach((t) => t.stop());
	};
	recorder.start(CHUNK_MS);

	// Level meter (RMS of the waveform).
	try {
		const audio = new AudioContext();
		s.audio = audio;
		const analyser = audio.createAnalyser();
		analyser.fftSize = 1024;
		audio.createMediaStreamSource(stream).connect(analyser);
		const buf = new Float32Array(analyser.fftSize);
		s.meter = window.setInterval(() => {
			analyser.getFloatTimeDomainData(buf);
			let sum = 0;
			for (const v of buf) sum += v * v;
			const rms = Math.sqrt(sum / buf.length);
			if (session === s && !s.stopping) setState({ level: Math.min(1, rms * 5) });
		}, METER_MS);
	} catch {
		// No meter; recording still works.
	}
	setState({ status: "recording" });
}

/** Stop the recording; resolves when the last final text has arrived (or after 3 s). */
export function stop(): Promise<void> {
	const s = session;
	if (!s) return Promise.resolve();
	if (!s.recorder) {
		// Still waiting for the mic: nothing was recorded.
		cancel();
		return Promise.resolve();
	}
	if (s.stopping) return s.done;
	s.stopping = true;
	setState({ status: "stopping", level: 0 });
	if (s.meter) window.clearInterval(s.meter);
	s.timeout = window.setTimeout(() => finish(s), STOP_TIMEOUT_MS);
	if (s.recorder.state !== "inactive") s.recorder.stop();
	return s.done;
}

/** Drop the recording: nothing more is inserted. */
export function cancel(): void {
	if (session) finish(session);
}

/** Target of the running recording (for Alt+N). */
export const currentTarget = (): DictationTarget | undefined => session?.target;

/** 🎤 click: stop if this target records, else start into it (stopping any other recording first). */
export function toggle(target: DictationTarget): void {
	if (session && session.target.id === target.id) void stop();
	else void start(target);
}
