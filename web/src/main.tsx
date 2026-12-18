import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles.css";
import { App } from "./App.tsx";
import { pruneDrafts } from "./drafts.ts";
import { Playground } from "./playground/Playground.tsx";
import { SandboxBar } from "./sandbox.tsx";

const path = location.pathname.replace(/\/+$/, "");
const page = path === "/memorera" ? "memorera" : "main";
if (page === "memorera") document.title = "Memorera · Learning Engine";
pruneDrafts();

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<SandboxBar />
		{/* /playground: sandbox only (Playground checks /api/health). */}
		{path === "/playground" ? <Playground /> : <App page={page} />}
	</StrictMode>,
);
