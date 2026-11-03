/**
 * Read-only Canvas REST API client.
 * Copied from the pi extension ~/.pi/agent/extensions/canvas/api.ts (which stays for terminal use).
 * Config: ~/.pi/agent/canvas.json -> { baseUrl, token } (created by /canvas-login in pi).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const AGENT_DIR = join(homedir(), ".pi", "agent");
export const CONFIG_PATH = join(AGENT_DIR, "canvas.json");
export const CACHE_DIR = join(AGENT_DIR, "canvas-cache");
export const DEFAULT_BASE_URL = "https://canvas.chalmers.se";

export interface CanvasConfig {
	baseUrl: string;
	token: string;
}

export function loadConfig(): CanvasConfig | undefined {
	if (!existsSync(CONFIG_PATH)) return undefined;
	try {
		const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
		if (typeof cfg.token !== "string" || !cfg.token) return undefined;
		return { baseUrl: (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ""), token: cfg.token };
	} catch {
		return undefined;
	}
}

export class CanvasError extends Error {}

type Params = Record<string, string | number | boolean | undefined | (string | number)[]>;

function buildUrl(baseUrl: string, path: string, params?: Params): string {
	const url = new URL(path.startsWith("http") ? path : `${baseUrl}/api/v1${path}`);
	for (const [key, value] of Object.entries(params ?? {})) {
		if (value === undefined) continue;
		if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, String(v));
		else url.searchParams.set(key, String(value));
	}
	return url.toString();
}

function nextLink(header: string | null): string | undefined {
	if (!header) return undefined;
	for (const part of header.split(",")) {
		const m = part.match(/<([^>]+)>;\s*rel="next"/);
		if (m) return m[1];
	}
	return undefined;
}

export class CanvasClient {
	constructor(
		private cfg: CanvasConfig,
		private signal?: AbortSignal,
	) {}

	get baseUrl() {
		return this.cfg.baseUrl;
	}

	/** The only network method: GET (read-only by construction). */
	private async request(url: string): Promise<Response> {
		const res = await fetch(url, {
			method: "GET",
			headers: { Authorization: `Bearer ${this.cfg.token}`, Accept: "application/json" },
			signal: this.signal,
		});
		if (res.ok) return res;
		if (res.status === 401) {
			throw new CanvasError("Canvas: 401 Unauthorized - the token is invalid or expired. Ask the user to run /canvas-login in pi (terminal).");
		}
		if (res.status === 403 || res.status === 404) {
			throw new CanvasError(`Canvas: ${res.status} - this item is not accessible (it may be hidden, locked, or the tab disabled for students).`);
		}
		const body = await res.text().catch(() => "");
		throw new CanvasError(`Canvas: HTTP ${res.status} ${res.statusText} ${body.slice(0, 300)}`);
	}

	async get<T = any>(path: string, params?: Params): Promise<T> {
		const res = await this.request(buildUrl(this.cfg.baseUrl, path, params));
		return (await res.json()) as T;
	}

	/** GET following Link rel="next" pagination. */
	async getAll<T = any>(path: string, params?: Params, maxPages = 50): Promise<T[]> {
		let url: string | undefined = buildUrl(this.cfg.baseUrl, path, { per_page: 100, ...params });
		const out: T[] = [];
		for (let i = 0; url && i < maxPages; i++) {
			const res = await this.request(url);
			const data = await res.json();
			if (Array.isArray(data)) out.push(...data);
			else out.push(data);
			url = nextLink(res.headers.get("link"));
		}
		return out;
	}

	/** Download raw bytes from an absolute (pre-signed) file URL. */
	async download(url: string): Promise<ArrayBuffer> {
		const res = await this.request(url);
		return await res.arrayBuffer();
	}
}
