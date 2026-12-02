import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import GraphApp from "./GraphApp.tsx";
import "./graph.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <GraphApp />
  </StrictMode>,
);
