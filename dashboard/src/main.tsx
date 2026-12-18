import "./i18n"; // must be imported before any component that calls useTranslation()
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

const root = document.getElementById("root");
if (root) {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <App
        borrower={import.meta.env.VITE_BORROWER ?? ""}
        wsUrl={import.meta.env.VITE_WS_URL ?? "http://localhost:3000"}
        apiKey={import.meta.env.VITE_API_KEY}
        apiBaseUrl={import.meta.env.VITE_API_BASE_URL ?? ""}
      />
    </React.StrictMode>,
  );
}
