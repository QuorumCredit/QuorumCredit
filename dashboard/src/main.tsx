import "./i18n"; // must be imported before any component that calls useTranslation()
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ConfigError from "./ConfigError";
import { resolveDashboardConfig } from "./config";

const root = document.getElementById("root");
if (root) {
  const result = resolveDashboardConfig(import.meta.env);
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      {result.ok ? (
        <App
          borrower={result.config.borrower}
          wsUrl={result.config.wsUrl}
          apiKey={result.config.apiKey}
          apiBaseUrl={result.config.apiBaseUrl}
        />
      ) : (
        <ConfigError errors={result.errors} />
      )}
    </React.StrictMode>,
  );
}
