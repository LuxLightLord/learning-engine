import { readFileSync, existsSync } from "node:fs";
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
	/** Full system prompt: _System + role body + USER.md. Replaces pi's default prompt. */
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

	if (problems.length > 0) throw new AgentLoadError(problems);

	// Strip frontmatter from _System.md / USER.md too, in case they get some later.
	const systemPrompt = [
		`<system_overview>\n${matter(systemRaw).content.trim()}\n</system_overview>`,
		`<role name="${name}">\n${role.content.trim()}\n</role>`,
		`<user_profile>\n${matter(userRaw).content.trim()}\n</user_profile>`,
	].join("\n\n");

	return { name, model, thinking, tools, skills, systemPrompt };
}
