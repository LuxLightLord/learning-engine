import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
	// Server port comes from the Engine root .env (PORT).
	const env = loadEnv(mode, path.resolve(import.meta.dirname, ".."), "");
	const serverPort = env.PORT || "5174";
	return {
		plugins: [react()],
		server: {
			host: "127.0.0.1",
			port: 5173,
			strictPort: true,
			open: true,
			proxy: {
				"/ws": { target: `ws://127.0.0.1:${serverPort}`, ws: true },
				"/api": { target: `http://127.0.0.1:${serverPort}` },
			},
		},
	};
});
