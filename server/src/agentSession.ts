import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	type FileEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { config } from "./config.ts";
import type { ModelChoice } from "./protocol.ts";
import { PUPPET_MODEL, PUPPET_PROVIDER, registerPuppet } from "./sandbox/puppet.ts";
import { customToolsFor, type ToolContext } from "./tools/registry.ts";
import { onlyTool } from "./tools/util.ts";
import { AgentLoadError, type AgentDefinition } from "./vault/agents.ts";

let modelRuntimePromise: Promise<ModelRuntime> | undefined;

/** Default ModelRuntime: uses your pi login (~/.pi/agent/auth.json). Shared by all sessions. */
function getModelRuntime(): Promise<ModelRuntime> {
	modelRuntimePromise ??= ModelRuntime.create().then((runtime) => {
		// Sandbox: the puppet model (Archive/sandbox-plan.md step 3).
		if (config.sandbox) registerPuppet(runtime);
		return runtime;
	});
	return modelRuntimePromise;
}

/** The model of a choice: claude = the agent's model: from Agent/*.md, puppet = the sandbox puppet. */
export async function modelForChoice(def: AgentDefinition, choice: ModelChoice = "claude") {
	const runtime = await getModelRuntime();
	if (choice === "claude") return findModel(runtime, def.model, def.name);
	if (!config.sandbox) throw new Error("The puppet model exists only in the sandbox.");
	const model = runtime.getModel(PUPPET_PROVIDER, PUPPET_MODEL);
	if (!model) throw new Error("The puppet model isn't registered.");
	return model;
}

/** Find a model by "provider/id", or by bare "id" among models you are logged in for. */
async function findModel(runtime: ModelRuntime, spec: string, agentName: string) {
	const slash = spec.indexOf("/");
	if (slash > 0) {
		const model = runtime.getModel(spec.slice(0, slash), spec.slice(slash + 1));
		if (!model) throw new AgentLoadError([`Agent/${agentName}.md: unknown model "${spec}"`]);
		return model;
	}
	const matches = (await runtime.getAvailable()).filter((m) => m.id === spec);
	if (matches.length === 0) {
		const known = runtime.getModels().some((m) => m.id === spec);
		const why = known ? "no provider you are logged in to offers it" : "unknown model";
		throw new AgentLoadError([`Agent/${agentName}.md: model "${spec}": ${why}`]);
	}
	if (matches.length > 1) {
		const options = matches.map((m) => `${m.provider}/${m.id}`).join(", ");
		throw new AgentLoadError([`Agent/${agentName}.md: model "${spec}" is ambiguous, use one of: ${options}`]);
	}
	return matches[0];
}

export interface SessionOptions {
	/** Per-session tool context (e.g. the job a headless session runs). */
	toolContext?: ToolContext;
	/** Where the session file is stored (default: config.sessionsDir). */
	sessionsDir?: string;
	/** Reopen this pi session file (resumed chat) instead of starting a new one. A missing file falls back to a new session. */
	sessionFile?: string;
	/** Sandbox only: claude (default) or puppet. */
	model?: ModelChoice;
	/** Keep the session in memory only (no session file), starting from these entries: the step-question side session. */
	inMemory?: FileEntry[];
	/** Only this custom tool runs; every other tool keeps its definition (same request, so the prompt cache hits) but refuses. */
	onlyTool?: string;
}

/** Creates a persistent pi session for an agent definition loaded from the vault. */
export async function createSessionForAgent(def: AgentDefinition, opts: SessionOptions = {}): Promise<AgentSession> {
	const cwd = config.vaultPath;
	const sessionsDir = opts.sessionsDir ?? config.sessionsDir;
	const modelRuntime = await getModelRuntime();
	const model = await modelForChoice(def, opts.model);

	// Only vault content goes into the prompt: no pi extensions, context files (AGENTS.md),
	// prompt templates or globally discovered skills.
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPromptOverride: () => def.systemPrompt,
		appendSystemPromptOverride: () => [],
		skillsOverride: () => ({ skills: def.skills.skills, diagnostics: [] }),
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd,
		modelRuntime,
		model,
		thinkingLevel: def.thinking,
		resourceLoader,
		tools: def.tools,
		customTools: onlyTool(customToolsFor(def.tools, opts.toolContext ?? {}), opts.onlyTool),
		sessionManager: opts.inMemory
			? SessionManager.inMemory(cwd, undefined, opts.inMemory)
			: opts.sessionFile && existsSync(opts.sessionFile)
				? SessionManager.open(opts.sessionFile, sessionsDir)
				: SessionManager.create(cwd, sessionsDir),
	});
	return session;
}
