import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { config } from "../config.ts";

/** Vault folder for originals (D18). */
export const MATERIAL_DIR = "Material";
export const INBOX_DIR = `${MATERIAL_DIR}/_inbox`;

export const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic|heif|tiff?|bmp)$/i;

/** Vault-relative path (forward slashes) → absolute path; refuses paths outside the vault. */
export function vaultAbs(rel: string): string {
	const abs = path.resolve(config.vaultPath, rel);
	const relBack = path.relative(config.vaultPath, abs);
	if (relBack.startsWith("..") || path.isAbsolute(relBack)) throw new Error(`Path outside the vault: ${rel}`);
	return abs;
}

/** Absolute path → vault-relative path with forward slashes. */
export function vaultRel(abs: string): string {
	return path.relative(config.vaultPath, abs).replace(/\\/g, "/");
}

/** Safe file name segment (Windows-safe, keeps extension). */
export function safeFileName(s: string): string {
	return (
		s
			.replace(/[<>:"/\\|?*\x00-\x1f#^[\]]/g, "_")
			.replace(/\s+/g, " ")
			.trim()
			.replace(/[. ]+$/, "")
			.slice(0, 120) || "_"
	);
}

export function subjectMaterialDir(code: string, sub: "canvas" | "uploads"): string {
	return `${MATERIAL_DIR}/${safeFileName(code)}/${sub}`;
}

/** A file name that doesn't exist yet in `absDir` (adds " (2)", " (3)", … before the extension). */
export function uniqueName(absDir: string, name: string): string {
	if (!existsSync(path.join(absDir, name))) return name;
	const ext = path.extname(name);
	const base = name.slice(0, name.length - ext.length);
	for (let i = 2; ; i++) {
		const candidate = `${base} (${i})${ext}`;
		if (!existsSync(path.join(absDir, candidate))) return candidate;
	}
}

/** Photos → JPEG, long side ≤ 1600 px, quality 80 (EXIF rotation applied). */
export async function downscalePhoto(input: Buffer): Promise<Buffer> {
	return sharp(input)
		.rotate()
		.resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
		.jpeg({ quality: 80 })
		.toBuffer();
}

/** Image files of a photo-set folder (sorted by name = page order), as absolute paths. */
export function photoSetFiles(absDir: string): string[] {
	if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];
	return readdirSync(absDir)
		.filter((f) => IMAGE_EXT.test(f))
		.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
		.map((f) => path.join(absDir, f));
}
