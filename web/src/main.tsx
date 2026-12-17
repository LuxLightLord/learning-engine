import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles.css";
import { App } from "./App.tsx";
import { SandboxBar } from "./sandbox.tsx";

const page = location.pathname.replace(/\/+$/, "") === "/memorera" ? "memorera" : "main";
if (page === "memorera") document.title = "Memorera · Learning Engine";

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<SandboxBar />
		<App page={page} />
	</StrictMode>,
);
