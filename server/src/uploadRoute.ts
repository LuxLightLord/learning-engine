/**
 * POST /api/upload (plan C7). Chat roles with `uploads: material` save attachments to Material/_inbox/
 * (photos downscaled to JPEG ≤ 1600 px, q 80). register_upload (uploads.ts) files them under a subject.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Request, Response } from "express";
import multer from "multer";
import { downscalePhoto, IMAGE_EXT, INBOX_DIR, safeFileName, uniqueName, vaultAbs } from "./documents/material.ts";
import { loadAgent } from "./vault/agents.ts";

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export interface UploadedFile {
	/** Vault-relative path in Material/_inbox/ */
	path: string;
	name: string;
	kind: "image" | "pdf";
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 30 } });

const isImage = (f: Express.Multer.File) => f.mimetype.startsWith("image/") || IMAGE_EXT.test(f.originalname);
const isPdf = (f: Express.Multer.File) => f.mimetype === "application/pdf" || /\.pdf$/i.test(f.originalname);

async function saveToInbox(files: Express.Multer.File[]): Promise<UploadedFile[]> {
	const dir = vaultAbs(INBOX_DIR);
	mkdirSync(dir, { recursive: true });
	const out: UploadedFile[] = [];
	for (const f of files) {
		// multer gives latin1-decoded names; restore UTF-8 (å, ä, ö).
		const original = Buffer.from(f.originalname, "latin1").toString("utf8");
		if (isPdf(f)) {
			const name = uniqueName(dir, safeFileName(original.replace(/\.pdf$/i, "")) + ".pdf");
			writeFileSync(path.join(dir, name), f.buffer);
			out.push({ path: `${INBOX_DIR}/${name}`, name: original, kind: "pdf" });
		} else if (isImage(f)) {
			const base = safeFileName(original.replace(/\.[^.]+$/, "")) || "foto";
			const name = uniqueName(dir, `${base}.jpg`);
			writeFileSync(path.join(dir, name), await downscalePhoto(f.buffer));
			out.push({ path: `${INBOX_DIR}/${name}`, name: original, kind: "image" });
		} else {
			throw new Error(`Unsupported file type: ${original} (only images and PDFs)`);
		}
	}
	return out;
}

/** POST /api/upload?agent=<Role> (multipart field "files"). */
export function uploadRoute(req: Request, res: Response): void {
	upload.array("files")(req, res, async (err: unknown) => {
		try {
			if (err) throw err;
			const agent = String(req.query.agent ?? "");
			if (loadAgent(agent).uploads !== "material") throw new Error(`Agent ${agent} does not store uploads (frontmatter uploads: material).`);
			const files = (req.files as Express.Multer.File[] | undefined) ?? [];
			res.json({ files: await saveToInbox(files) });
		} catch (e) {
			res.status(400).json({ error: (e as Error).message ?? String(e) });
		}
	});
}

