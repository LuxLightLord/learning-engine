import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles.css";
import { App } from "./App.tsx";

const page = location.pathname.replace(/\/+$/, "") === "/memorera" ? "memorera" : "main";
if (page === "memorera") document.title = "Memorera · Learning Engine";

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<App page={page} />
	</StrictMode>,
);
