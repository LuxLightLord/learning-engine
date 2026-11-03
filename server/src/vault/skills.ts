import { existsSync } from "node:fs";
import path from "node:path";
import { loadSkillsFromDir, type Skill } from "@earendil-works/pi-coding-agent";
import { config } from "../config.ts";

export interface ResolvedSkills {
	skills: Skill[];
	problems: string[];
}

/** Resolves frontmatter skill names to vault Skills/<name>/SKILL.md. */
export function resolveSkills(names: string[]): ResolvedSkills {
	const skills: Skill[] = [];
	const problems: string[] = [];
	for (const name of names) {
		const dir = path.join(config.vaultPath, "Skills", name);
		if (!existsSync(path.join(dir, "SKILL.md"))) {
			problems.push(`unknown skill "${name}" (no Skills/${name}/SKILL.md)`);
			continue;
		}
		const result = loadSkillsFromDir({ dir, source: "vault" });
		for (const d of result.diagnostics) problems.push(`skill "${name}": ${d.message}`);
		if (result.skills.length === 0) problems.push(`skill "${name}" could not be loaded (missing description?)`);
		skills.push(...result.skills);
	}
	return { skills, problems };
}
