import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

/**
 * The sandbox's PWA (Archive/desktop-app-plan.md step 5): /manifest.webmanifest and the favicon become the orange
 * "Learning Engine SANDBOX" variant (the Engine does the same in production mode).
 */
const sandboxManifest = (): Plugin => ({
	name: "sandbox-manifest",
	configureServer(server) {
		server.middlewares.use((req, _res, next) => {
			if (req.url === "/manifest.webmanifest") req.url = "/manifest-sandbox.webmanifest";
			else if (req.url === "/icon-192.png") req.url = "/icon-sandbox-192.png";
			next();
		});
	},
});

export default defineConfig(({ mode }) => {
	const root = path.resolve(import.meta.dirname, "..");
	// Sandbox mode (ENGINE_ENV=sandbox, Archive/sandbox-plan.md): only .env.sandbox, so a missing key never falls
	// back to the real Engine's .env. Otherwise the Engine root .env as before.
	const sandbox = process.env.ENGINE_ENV === "sandbox";
	const sandboxEnv = path.join(root, ".env.sandbox");
	if (sandbox && !existsSync(sandboxEnv)) throw new Error(`Missing ${sandboxEnv}.`);
	const env = sandbox ? (parseEnv(readFileSync(sandboxEnv, "utf8")) as Record<string, string | undefined>) : loadEnv(mode, root, "");
	if (sandbox && !env.PORT) throw new Error("PORT is missing in .env.sandbox.");
	const serverPort = env.PORT || "5174";
	const webPort = Number(env.WEB_PORT || "5173");
	return {
		plugins: sandbox ? [react(), sandboxManifest()] : [react()],
		server: {
			host: "127.0.0.1",
			port: webPort,
			strictPort: true,
			// Started by the tray (Archive/desktop-app-plan.md step 6): its Open opens the app window instead.
			open: process.env.ENGINE_TRAY !== "1",
			proxy: {
				"/ws": { target: `ws://127.0.0.1:${serverPort}`, ws: true },
				"/api": { target: `http://127.0.0.1:${serverPort}` },
			},
		},
	};
});
