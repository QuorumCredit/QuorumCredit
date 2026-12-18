import React, { useState } from "react";
import LoanStatusDashboard from "./LoanStatusDashboard";
import CredentialAnalyticsDashboard from "./CredentialAnalyticsDashboard";

/** Views the dashboard shell can show. */
export type DashboardView = "loans" | "credentials";

export interface AppProps {
  borrower: string;
  wsUrl: string;
  apiKey?: string;
  /** Base URL of the REST API that serves `/analytics/credentials/:holderId`. */
  apiBaseUrl: string;
  /** Initial view; defaults to the loan dashboard. */
  initialView?: DashboardView;
}

const VIEWS: Array<{ id: DashboardView; label: string }> = [
  { id: "loans", label: "Loans" },
  { id: "credentials", label: "Credential Analytics" },
];

/**
 * Application shell. Mounts the loan dashboard and the credential analytics
 * dashboard behind a tab bar so the credential view is reachable by users
 * (#2305).
 *
 * The loan dashboard stays mounted while the credential tab is active so its
 * WebSocket subscription and filter state are not torn down on every switch.
 */
export const App: React.FC<AppProps> = ({
  borrower,
  wsUrl,
  apiKey,
  apiBaseUrl,
  initialView = "loans",
}) => {
  const [view, setView] = useState<DashboardView>(initialView);
  const [holderInput, setHolderInput] = useState("");
  const [holderId, setHolderId] = useState<string | null>(null);

  const onHolderSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = holderInput.trim();
    setHolderId(trimmed === "" ? null : trimmed);
  };

  return (
    <div>
      <nav aria-label="Dashboard views">
        <div role="tablist" style={{ display: "flex", gap: 8, padding: 16 }}>
          {VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              role="tab"
              id={`tab-${v.id}`}
              aria-selected={view === v.id}
              aria-controls={`panel-${v.id}`}
              onClick={() => setView(v.id)}
              style={{
                padding: "8px 16px",
                borderRadius: 8,
                border: "1px solid #334155",
                background: view === v.id ? "#3b82f6" : "transparent",
                color: view === v.id ? "#ffffff" : "#f1f5f9",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {v.label}
            </button>
          ))}
        </div>
      </nav>

      <div
        role="tabpanel"
        id="panel-loans"
        aria-labelledby="tab-loans"
        hidden={view !== "loans"}
      >
        <LoanStatusDashboard borrower={borrower} wsUrl={wsUrl} apiKey={apiKey} />
      </div>

      <div
        role="tabpanel"
        id="panel-credentials"
        aria-labelledby="tab-credentials"
        hidden={view !== "credentials"}
        style={{ padding: 16 }}
      >
        <form onSubmit={onHolderSubmit} style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <label htmlFor="holder-id" style={{ color: "#cbd5e1", alignSelf: "center" }}>
            Holder ID
          </label>
          <input
            id="holder-id"
            name="holderId"
            value={holderInput}
            onChange={(e) => setHolderInput(e.target.value)}
            autoComplete="off"
            style={{ padding: 8, borderRadius: 6, minWidth: 260 }}
          />
          <button type="submit" style={{ padding: "8px 16px", borderRadius: 6, cursor: "pointer" }}>
            Load
          </button>
        </form>
        {holderId ? (
          <CredentialAnalyticsDashboard holderId={holderId} apiBaseUrl={apiBaseUrl} />
        ) : (
          <p style={{ color: "#94a3b8" }}>Enter a holder ID to view credential analytics.</p>
        )}
      </div>
    </div>
  );
};

export default App;
