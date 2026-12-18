/**
 * Issue #2308: receives "missing translation key" reports from the dashboard
 * and exposes them as a Prometheus counter, so translation gaps are visible.
 *
 * The endpoint is unauthenticated (it is called from browsers via sendBeacon),
 * so input is strictly validated and the number of distinct series is capped:
 * a client cannot grow the metrics registry without bound.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { metrics } from "./metricsRegistry.js";
import { readRequestBody, RequestBodyTooLargeError } from "./requestBody.js";

export const I18N_MISSING_KEY_METRIC = "qc_i18n_missing_key_total";

const MAX_BODY_BYTES = 1024;
/** Upper bound on distinct (key, locale) series before overflow bucketing. */
export const MAX_I18N_MISSING_SERIES = 500;
const OVERFLOW_LABEL = "__overflow__";

const KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const LOCALE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

export interface MissingKeyReport {
  key: string;
  locale: string;
}

/** Returns a validated report, or null if the payload is not an acceptable shape. */
export function parseMissingKeyReport(value: unknown): MissingKeyReport | null {
  if (typeof value !== "object" || value === null) return null;
  const { key, locale } = value as Record<string, unknown>;
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) return null;
  if (typeof locale !== "string" || !LOCALE_PATTERN.test(locale)) return null;
  return { key, locale };
}

const trackedSeries = new Set<string>();

/** Records one report, bucketing into an overflow series once the cap is reached. */
export function recordMissingKey({ key, locale }: MissingKeyReport): void {
  const id = `${locale}\u0000${key}`;
  if (!trackedSeries.has(id)) {
    if (trackedSeries.size >= MAX_I18N_MISSING_SERIES) {
      metrics.incCounterWithLabels(I18N_MISSING_KEY_METRIC, {
        key: OVERFLOW_LABEL,
        locale: OVERFLOW_LABEL,
      });
      return;
    }
    trackedSeries.add(id);
  }
  metrics.incCounterWithLabels(I18N_MISSING_KEY_METRIC, { key, locale });
}

/** Test-only: forget tracked series so cap behaviour can be exercised. */
export function resetI18nMissingKeySeriesForTests(): void {
  trackedSeries.clear();
}

/** POST /api/v1/telemetry/i18n-missing-key — 204 on accept, 4xx on bad input. */
export async function handleI18nMissingKeyReport(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let raw: Buffer;
  try {
    raw = await readRequestBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const status = err instanceof RequestBodyTooLargeError ? 413 : 400;
    res.writeHead(status);
    res.end();
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    parsed = null;
  }

  const report = parseMissingKeyReport(parsed);
  if (!report) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "expected { key, locale } with valid formats" }));
    return;
  }

  recordMissingKey(report);
  res.writeHead(204);
  res.end();
}
