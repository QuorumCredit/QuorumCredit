import React from "react";

/** Full-page message shown instead of the dashboard when configuration is invalid (#2306). */
export const ConfigError: React.FC<{ errors: string[] }> = ({ errors }) => (
  <div
    role="alert"
    aria-label="Dashboard configuration error"
    style={{
      minHeight: "100vh",
      background: "#0f172a",
      color: "#f1f5f9",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: 12,
      padding: 32,
      fontFamily: "system-ui, -apple-system, sans-serif",
    }}
  >
    <h2 style={{ margin: 0, color: "#ef4444" }}>Dashboard is not configured</h2>
    <ul style={{ color: "#94a3b8", maxWidth: 640 }}>
      {errors.map((e) => (
        <li key={e}>{e}</li>
      ))}
    </ul>
  </div>
);

export default ConfigError;
