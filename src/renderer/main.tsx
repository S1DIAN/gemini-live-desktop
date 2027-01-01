import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app/App";
import "./styles.css";

if (import.meta.env.MODE === "native") {
  const { nativeBridge } = await import("./nativeBridge");
  window.appApi = nativeBridge();
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
