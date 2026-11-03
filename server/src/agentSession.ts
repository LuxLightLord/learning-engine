import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { config } from "./config.ts";
import { customToolsFor, type ToolContext } from "./tools/registry.ts";
import { AgentLoadError, type AgentDefinition } from "./vault/agents.ts";

let modelRuntimePromise: Promise<ModelRuntime> | undefined;

/** Default ModelRuntime: uses your pi login (~/.pi/agent/auth.json). Shared by all sessions. */
function getModelRuntime(): Promise<ModelRuntime> {
	modelRuntimePromise ??= ModelRuntime.create();
	return modelRuntimePromise;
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
}

/** Creates a persistent pi session for an agent definition loaded from the vault. */
export async function createSessionForAgent(def: AgentDefinition, opts: SessionOptions = {}): Promise<AgentSession> {
	const cwd = config.vaultPath;
	const modelRuntime = await getModelRuntime();
	const model = await findModel(modelRuntime, def.model, def.name);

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
		customTools: customToolsFor(def.tools, opts.toolContext ?? {}),
		sessionManager: SessionManager.create(cwd, opts.sessionsDir ?? config.sessionsDir),
	});
	return session;
}
