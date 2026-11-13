import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import { config } from "../config.ts";
import { isKnownTool } from "../tools/registry.ts";
import { resolveSkills, type ResolvedSkills } from "./skills.ts";

type ThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** An agent role loaded from Agent/<Role>.md in the vault. */
export interface AgentDefinition {
	name: string;
	model: string;
	thinking: ThinkingLevel;
	tools: string[];
	skills: ResolvedSkills;
	/** false = headless role (jobs only), hidden from the picker. */
	chat: boolean;
	/** "material": chat attachments are saved to Material/_inbox/. */
	uploads: "material" | undefined;
	/**
	 * Full system prompt: the `# Prompt` parts of _System, the role note, the included notes and the
	 * example notes, plus USER.md (whole). Replaces pi's default prompt.
	 */
	systemPrompt: string;
}

/** Thrown when an agent definition cannot be loaded; `problems` are shown in the UI. */
export class AgentLoadError extends Error {
	constructor(public readonly problems: string[]) {
		super(problems.join("\n"));
		this.name = "AgentLoadError";
	}
}

function readVaultNote(relPath: string, problems: string[]): string | undefined {
	const file = path.join(config.vaultPath, relPath);
	if (!existsSync(file)) {
		problems.push(`Missing vault note: ${relPath}`);
		return undefined;
	}
	return readFileSync(file, "utf8");
}

/**
 * Agent notes have a `# Notes` part (for humans/other agents) and a `# Prompt` part. Only the text
 * after the first line that is exactly `# Prompt` is sent to the model; the heading itself is not.
 */
function promptPart(relPath: string, body: string, problems: string[]): string {
	const match = /^# Prompt[ \t]*\r?$/m.exec(body);
	if (!match) {
		problems.push(`${relPath}: missing "# Prompt" heading`);
		return "";
	}
	return body.slice(match.index + match[0].length).trim();
}

function asStringList(value: unknown, field: string, problems: string[]): string[] {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;
	problems.push(`Frontmatter "${field}" must be a list of names`);
	return [];
}

export function loadAgent(name: string): AgentDefinition {
	const problems: string[] = [];
	if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new AgentLoadError([`Invalid agent name "${name}"`]);

	const roleRaw = readVaultNote(`Agent/${name}.md`, problems);
	const systemRaw = readVaultNote("Agent/_System.md", problems);
	const userRaw = readVaultNote("USER.md", problems);
	if (roleRaw === undefined || systemRaw === undefined || userRaw === undefined) {
		throw new AgentLoadError(problems);
	}

	const role = matter(roleRaw);
	const fm = role.data as Record<string, unknown>;

	const model = typeof fm.model === "string" ? fm.model.trim() : "";
	if (!model) problems.push(`Agent/${name}.md: frontmatter "model" is required`);

	const thinkingRaw = fm.thinking ?? "medium";
	const thinking = THINKING_LEVELS.includes(thinkingRaw as ThinkingLevel) ? (thinkingRaw as ThinkingLevel) : "medium";
	if (!THINKING_LEVELS.includes(thinkingRaw as ThinkingLevel)) {
		problems.push(`Agent/${name}.md: unknown thinking level "${String(thinkingRaw)}" (allowed: ${THINKING_LEVELS.join(", ")})`);
	}

	const tools = asStringList(fm.tools, "tools", problems);
	for (const tool of tools) {
		if (!isKnownTool(tool)) problems.push(`Agent/${name}.md: unknown tool "${tool}"`);
	}

	const skillNames = asStringList(fm.skills, "skills", problems);
	const skills = resolveSkills(skillNames);
	problems.push(...skills.problems.map((p) => `Agent/${name}.md: ${p}`));
	// pi only lists skills in the prompt when the agent can read files (read or bash).
	if (skillNames.length > 0 && !tools.includes("read") && !tools.includes("bash")) {
		problems.push(`Agent/${name}.md: skills need the "read" (or "bash") tool so the agent can open SKILL.md`);
	}

	const chat = fm.chat === undefined ? true : fm.chat;
	if (typeof chat !== "boolean") problems.push(`Agent/${name}.md: frontmatter "chat" must be true or false`);

	const uploads = fm.uploads === "material" ? ("material" as const) : undefined;
	if (fm.uploads !== undefined && fm.uploads !== null && fm.uploads !== "material") {
		problems.push(`Agent/${name}.md: frontmatter "uploads" must be "material" or absent`);
	}

	// include: shared rule notes, examples: one-shot example notes (Agent/<name>.md, only their # Prompt part),
	// inserted after the role body (includes first, then examples).
	const embedNotes = (field: "include" | "examples", tag: "shared_rules" | "example"): string[] => {
		const out: string[] = [];
		for (const inc of asStringList(fm[field], field, problems)) {
			if (!/^[A-Za-z0-9_-]+$/.test(inc)) {
				problems.push(`Agent/${name}.md: invalid ${field} name "${inc}"`);
				continue;
			}
			const raw = readVaultNote(`Agent/${inc}.md`, problems);
			if (raw !== undefined) {
				const text = promptPart(`Agent/${inc}.md`, matter(raw).content, problems);
				out.push(`<${tag} name="${inc}">\n${text}\n</${tag}>`);
			}
		}
		return out;
	};
	const includes = embedNotes("include", "shared_rules");
	const examples = embedNotes("examples", "example");

	// Strip frontmatter from _System.md / USER.md too, in case they get some later.
	const systemText = promptPart("Agent/_System.md", matter(systemRaw).content, problems);
	const roleText = promptPart(`Agent/${name}.md`, role.content, problems);

	if (problems.length > 0) throw new AgentLoadError(problems);

	const systemPrompt = [
		`<system_overview>\n${systemText}\n</system_overview>`,
		`<role name="${name}">\n${roleText}\n</role>`,
		...includes,
		...examples,
		`<user_profile>\n${matter(userRaw).content.trim()}\n</user_profile>`,
	].join("\n\n");

	return { name, model, thinking, tools, skills, chat: chat as boolean, uploads, systemPrompt };
}

/**
 * Chat roles for the picker: Agent/*.md not starting with "_", with a frontmatter `model`,
 * and without `chat: false`. (Notes without frontmatter, e.g. drafts, are not listed.)
 */
export function listChatAgents(): string[] {
	const dir = path.join(config.vaultPath, "Agent");
	const out: string[] = [];
	for (const file of readdirSync(dir)) {
		if (!file.endsWith(".md") || file.startsWith("_")) continue;
		const name = file.slice(0, -3);
		if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
		try {
			const fm = matter(readFileSync(path.join(dir, file), "utf8")).data as Record<string, unknown>;
			if (typeof fm.model !== "string" || !fm.model.trim()) continue;
			if (fm.chat === false) continue;
			out.push(name);
		} catch {
			// Broken frontmatter: not listed (loading it would show the error).
		}
	}
	return out.sort((a, b) => a.localeCompare(b));
}
