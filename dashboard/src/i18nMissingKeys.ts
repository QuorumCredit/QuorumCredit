/**
 * i18nMissingKeys.ts — issue #2308.
 *
 * Handles i18next "missing key" events without flooding the console:
 *   - each (locale, key) pair is handled once per page load, so repeated
 *     lookups of the same gap produce a single signal;
 *   - the console warning is only emitted in development;
 *   - every first-seen gap is reported to the metrics endpoint so translation
 *     gaps in production are visible to operators.
 *
 * Kept free of i18next and import.meta so the logic can be unit-tested with
 * injected dependencies.
 */

export interface MissingKeyReport {
  key: string;
  locale: string;
}

export interface MissingKeyHandlerOptions {
  /** True only in development: gates the console warning. */
  isDev: boolean;
  /** Console sink, injected for tests. */
  warn: (message: string) => void;
  /** Sends one report to the metrics endpoint. Must not throw. */
  report: (report: MissingKeyReport) => void;
}

/**
 * Returns an i18next `missingKeyHandler`. The returned function deduplicates
 * by (locale, key) for the lifetime of the handler.
 */
export function createMissingKeyHandler(options: MissingKeyHandlerOptions) {
  const seen = new Set<string>();

  return (lngs: readonly string[], _namespace: string, key: string): void => {
    const locale = lngs[0] ?? "unknown";
    const id = `${locale}\u0000${key}`;
    if (seen.has(id)) return;
    seen.add(id);

    if (options.isDev) {
      options.warn(`[i18n] missing key: ${key} (${locale})`);
    }
    try {
      options.report({ key, locale });
    } catch {
      // Reporting is best-effort; a telemetry failure must never break rendering.
    }
  };
}

/**
 * Builds the reporter used in the browser. Uses `navigator.sendBeacon` with a
 * `text/plain` body so the request is a CORS "simple" request (no preflight)
 * and survives page unload. Falls back to a keepalive fetch.
 */
export function buildBrowserReporter(
  endpoint: string | undefined,
  env: {
    sendBeacon?: (url: string, data: string) => boolean;
    fetch?: (url: string, init: RequestInit) => Promise<unknown>;
  } = {},
): (report: MissingKeyReport) => void {
  if (!endpoint) return () => {};

  return (report) => {
    const body = JSON.stringify(report);
    if (env.sendBeacon?.(endpoint, body)) return;
    void env.fetch?.(endpoint, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body,
      keepalive: true,
    })?.catch(() => {});
  };
}
