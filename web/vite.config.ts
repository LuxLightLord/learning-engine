import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
	const root = path.resolve(import.meta.dirname, "..");
	// Sandbox mode (ENGINE_ENV=sandbox, Plans/sandbox-plan.md): only .env.sandbox, so a missing key never falls
	// back to the real Engine's .env. Otherwise the Engine root .env as before.
	const sandbox = process.env.ENGINE_ENV === "sandbox";
	const sandboxEnv = path.join(root, ".env.sandbox");
	if (sandbox && !existsSync(sandboxEnv)) throw new Error(`Missing ${sandboxEnv}.`);
	const env = sandbox ? (parseEnv(readFileSync(sandboxEnv, "utf8")) as Record<string, string | undefined>) : loadEnv(mode, root, "");
	if (sandbox && !env.PORT) throw new Error("PORT is missing in .env.sandbox.");
	const serverPort = env.PORT || "5174";
	const webPort = Number(env.WEB_PORT || "5173");
	return {
		plugins: [react()],
		server: {
			host: "127.0.0.1",
			port: webPort,
			strictPort: true,
			open: true,
			proxy: {
				"/ws": { target: `ws://127.0.0.1:${serverPort}`, ws: true },
				"/api": { target: `http://127.0.0.1:${serverPort}` },
			},
		},
	};
});
