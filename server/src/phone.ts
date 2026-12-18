/**
 * Phone upload over the LAN (Archive/grader.md §2.4): a separate minimal listener on all interfaces
 * (PHONE_PORT, default 5175) that ONLY serves GET/POST /p/:token: a tiny upload page and its multipart
 * upload. Everything else is 404; the main app stays on 127.0.0.1.
 *
 * Tokens are 128-bit random, bound to one viewer (a tab's socket: owner) and one target (composer, a tenta card's
 * problem, or a mock). They expire on submit/send, on chat change (revoked by the viewer) or after
 * 30 min. Photos are downscaled (long side ≤ 1568 px, JPEG q 85) and pushed to the owner; nothing is
 * written to disk.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import express from "express";
import multer from "multer";
import QRCode from "qrcode";
import sharp from "sharp";
import { config } from "./config.ts";
import type { ImageAttachment, PhoneTarget } from "./protocol.ts";

const TTL_MS = 30 * 60 * 1000;
const MAX_SIDE = 1568;
const MAX_FILES = 20;
const MAX_BYTES = 40 * 1024 * 1024;

type Deliver = (images: ImageAttachment[], problem?: number) => void;

interface TokenEntry {
	owner: object;
	target: PhoneTarget;
	/** Mock: the problems the phone page can pick from. */
	problems: number[] | null;
	expires: number;
	deliver: Deliver;
}

const tokens = new Map<string, TokenEntry>();

function sweep(): void {
	const now = Date.now();
	for (const [k, t] of tokens) if (t.expires < now) tokens.delete(k);
}

/** A private LAN IPv4 address (192.168.x preferred, then 10.x, then 172.16–31.x); undefined = none. */
export function lanAddress(): string | undefined {
	const addrs: string[] = [];
	for (const list of Object.values(networkInterfaces())) {
		for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) addrs.push(a.address);
	}
	const rank = (ip: string) =>
		ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 9;
	return addrs.filter((ip) => rank(ip) < 9).sort((a, b) => rank(a) - rank(b))[0];
}

/** A fresh token for the owner's target: the page URL and its QR code (SVG), or an error when there is no LAN address. */
export async function createPhoneToken(
	owner: object,
	target: PhoneTarget,
	deliver: Deliver,
	problems: number[] | null = null,
): Promise<{ url: string; qr_svg: string } | { error: string }> {
	sweep();
	const ip = lanAddress();
	if (!ip) return { error: "Inget lokalt nätverk" };
	const token = randomBytes(16).toString("hex");
	tokens.set(token, { owner, target, problems, expires: Date.now() + TTL_MS, deliver });
	const url = `http://${ip}:${config.phonePort}/p/${token}`;
	const qr_svg = await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
	return { url, qr_svg };
}

/** Revoke the owner's tokens (all, or those whose target matches). */
export function revokePhoneTokens(owner: object, match?: (t: PhoneTarget) => boolean): void {
	for (const [k, t] of tokens) if (t.owner === owner && (!match || match(t.target))) tokens.delete(k);
}

/** Revoke every owner's tokens whose target matches (a tenta card / mock handed in from any tab). */
export function revokePhoneTokensWhere(match: (t: PhoneTarget) => boolean): void {
	for (const [k, t] of tokens) if (match(t.target)) tokens.delete(k);
}

function live(token: string): TokenEntry | undefined {
	sweep();
	return /^[0-9a-f]{32}$/.test(token) ? tokens.get(token) : undefined;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function page(t: TokenEntry): string {
	const what =
		t.target.kind === "composer"
			? "Bilder till chatten"
			: t.target.kind === "card"
				? `Tentakort · uppgift ${t.target.problem}`
				: t.target.kind === "memorize_card"
					? "Memorera · kort"
					: "Provtenta";
	const picker = t.problems?.length
		? `<label>Uppgift <select name="problem">${t.problems.map((n) => `<option value="${n}">${n}</option>`).join("")}</select></label>`
		: "";
	return `<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ladda upp</title>
<style>
body{font-family:system-ui,sans-serif;background:#1e1f22;color:#e6e6e6;margin:0;padding:20px;}
h1{font-size:1.2em;margin:0 0 14px}form{display:flex;flex-direction:column;gap:14px}
select,input,button{font-size:1.1em}button{background:#7aa2f7;color:#111;border:none;border-radius:8px;padding:14px}
button:disabled{opacity:.5}#s{min-height:1.5em}.ok{color:#73c991}.err{color:#f7768e}
</style></head><body>
<h1>${esc(what)}</h1>
<form id="f">
${picker}
<input type="file" name="photos" accept="image/*" multiple required>
<button type="submit">Skicka</button>
<div id="s"></div>
</form>
<script>
const f=document.getElementById('f'),s=document.getElementById('s'),b=f.querySelector('button');
f.addEventListener('submit',async(e)=>{e.preventDefault();b.disabled=true;s.className='';s.textContent='Skickar…';
try{const r=await fetch(location.pathname,{method:'POST',body:new FormData(f)});const t=await r.text();
if(!r.ok)throw new Error(r.status===404?'Länken har gått ut. Skanna en ny QR-kod.':t);
s.className='ok';s.textContent=t;f.querySelector('input[type=file]').value='';}
catch(err){s.className='err';s.textContent=err.message;}finally{b.disabled=false;}});
</script></body></html>`;
}

async function downscale(buf: Buffer): Promise<ImageAttachment> {
	const out = await sharp(buf).rotate().resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
	return { data: out.toString("base64"), mimeType: "image/jpeg" };
}

/** Downscale any photo the same way (card / mock photos picked in the browser). */
export const downscaleForModel = async (img: ImageAttachment): Promise<ImageAttachment> => downscale(Buffer.from(img.data, "base64"));

export function startPhoneListener(): void {
	const app = express();
	app.disable("x-powered-by");
	const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: MAX_FILES } });
	const notFound = (res: express.Response) => res.status(404).type("text/plain").send("404");

	app.get("/p/:token", (req, res) => {
		const t = live(req.params.token);
		if (!t) return void notFound(res);
		res.set("Cache-Control", "no-store").type("html").send(page(t));
	});
	app.post("/p/:token", (req, res) => {
		if (!live(req.params.token)) return void notFound(res);
		upload.array("photos", MAX_FILES)(req, res, async (err: unknown) => {
			try {
				const t = live(req.params.token);
				if (!t) return void notFound(res);
				if (err) throw err;
				const files = ((req.files as Express.Multer.File[] | undefined) ?? []).filter((f) => f.mimetype.startsWith("image/"));
				if (files.length === 0) return void res.status(400).type("text/plain").send("Inga bilder.");
				let problem: number | undefined;
				if (t.problems?.length) {
					problem = Number((req.body as { problem?: string } | undefined)?.problem);
					if (!t.problems.includes(problem)) return void res.status(400).type("text/plain").send("Välj en uppgift.");
				}
				const images = await Promise.all(files.map((f) => downscale(f.buffer)));
				t.deliver(images, problem);
				res.type("text/plain").send(`Skickat ✓ ${images.length} bild${images.length > 1 ? "er" : ""}${problem ? ` (uppgift ${problem})` : ""}. Du kan skicka fler.`);
			} catch (e) {
				res.status(400).type("text/plain").send((e as Error).message ?? String(e));
			}
		});
	});
	app.use((_req, res) => notFound(res));

	const server = createServer(app);
	server.on("error", (e) => console.warn(`[engine] phone upload listener failed: ${(e as Error).message}`));
	server.listen(config.phonePort, "0.0.0.0", () => {
		console.log(`[engine] phone upload listener on port ${config.phonePort} (LAN: ${lanAddress() ?? "no address"})`);
	});
}
