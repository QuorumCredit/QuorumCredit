/**
 * Error reporting for React error boundaries (#2307).
 *
 * Development: the full component stack is logged to the console, which
 * helps debugging.
 *
 * Production: component stacks reveal internal file layout to anyone with
 * devtools open, so they are never logged or sent. Only a sanitized summary
 * (boundary name, error name, truncated message with paths and URLs removed)
 * is logged and, when `VITE_ERROR_REPORT_URL` is configured, posted to that
 * endpoint.
 */

export interface CaughtErrorContext {
  /** Name of the boundary that caught the error, e.g. "DashboardErrorBoundary". */
  source: string;
  error: Error;
  /** React `info.componentStack`. Used in development only. */
  componentStack?: string | null;
}

export interface ReportOptions {
  isDev: boolean;
  /** Production report endpoint. Reports are skipped when empty. */
  endpoint?: string;
  /** Transport used to post the report. Defaults to `fetch` with keepalive. */
  send?: (url: string, body: string) => void;
}

export interface SanitizedError {
  name: string;
  message: string;
}

const MAX_MESSAGE_LENGTH = 200;

/** Strip URLs and filesystem-like paths, then truncate. */
export function sanitizeError(error: Error): SanitizedError {
  const rawMessage = typeof error.message === "string" ? error.message : "";
  const scrubbed = rawMessage
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/(?:[A-Za-z]:)?(?:\/|\\)[\w.\-\\/]+/g, "[path]");
  const message =
    scrubbed.length > MAX_MESSAGE_LENGTH
      ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH)}…`
      : scrubbed;
  return {
    name: typeof error.name === "string" && error.name !== "" ? error.name : "Error",
    message,
  };
}

function defaultSend(url: string, body: string): void {
  if (typeof fetch !== "function") return;
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {
    // Reporting must never throw from inside an error boundary.
  });
}

export function defaultReportOptions(): ReportOptions {
  return {
    isDev: Boolean(import.meta.env.DEV),
    endpoint: import.meta.env.VITE_ERROR_REPORT_URL || undefined,
  };
}

export function reportCaughtError(
  ctx: CaughtErrorContext,
  options: ReportOptions = defaultReportOptions(),
): void {
  if (options.isDev) {
    console.error(`[${ctx.source}] Caught render error:`, ctx.error, ctx.componentStack);
    return;
  }

  const sanitized = sanitizeError(ctx.error);
  console.error(
    `[${ctx.source}] Caught render error: ${sanitized.name}: ${sanitized.message}`,
  );

  if (options.endpoint) {
    const body = JSON.stringify({
      source: ctx.source,
      name: sanitized.name,
      message: sanitized.message,
      timestamp: new Date().toISOString(),
    });
    (options.send ?? defaultSend)(options.endpoint, body);
  }
}
