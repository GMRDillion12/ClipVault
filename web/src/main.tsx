import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.tsx";
import "./styles.css";
import { registerServiceWorker } from "./lib/pwa.ts";

if (import.meta.env.PROD) window.addEventListener("load", () => registerServiceWorker());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
