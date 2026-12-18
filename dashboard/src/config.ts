/**
 * Runtime configuration for the dashboard, resolved from Vite env variables.
 *
 * In development a missing `VITE_WS_URL` falls back to a local server. In a
 * production build the same omission is an error: the dashboard refuses to
 * mount and shows the configuration problem, instead of silently connecting
 * to localhost and presenting an empty dashboard (#2306).
 */

export const DEV_WS_URL = "http://localhost:3000";

export interface DashboardEnv {
  PROD: boolean;
  VITE_WS_URL?: string;
  VITE_BORROWER?: string;
  VITE_API_KEY?: string;
  VITE_API_BASE_URL?: string;
  VITE_ERROR_REPORT_URL?: string;
}

export interface DashboardConfig {
  borrower: string;
  wsUrl: string;
  apiKey?: string;
  apiBaseUrl: string;
  errorReportUrl?: string;
}

export type DashboardConfigResult =
  | { ok: true; config: DashboardConfig }
  | { ok: false; errors: string[] };

function isValidUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ||
      parsed.protocol === "ws:" || parsed.protocol === "wss:";
  } catch {
    return false;
  }
}

export function resolveDashboardConfig(env: DashboardEnv): DashboardConfigResult {
  const errors: string[] = [];

  let wsUrl = (env.VITE_WS_URL ?? "").trim();
  if (wsUrl === "") {
    if (env.PROD) {
      errors.push("VITE_WS_URL is not set. Set it to the URL of the QuorumCredit event server before building.");
    } else {
      wsUrl = DEV_WS_URL;
    }
  } else if (!isValidUrl(wsUrl)) {
    errors.push(`VITE_WS_URL is not a valid URL: "${wsUrl}".`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const apiKey = (env.VITE_API_KEY ?? "").trim();
  const errorReportUrl = (env.VITE_ERROR_REPORT_URL ?? "").trim();

  return {
    ok: true,
    config: {
      borrower: (env.VITE_BORROWER ?? "").trim(),
      wsUrl,
      apiKey: apiKey === "" ? undefined : apiKey,
      apiBaseUrl: (env.VITE_API_BASE_URL ?? "").trim(),
      errorReportUrl: errorReportUrl === "" ? undefined : errorReportUrl,
    },
  };
}
