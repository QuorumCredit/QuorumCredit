/**
 * Issue #2308: missing-translation-key telemetry endpoint.
 *
 * Covers:
 *   1. Valid reports are counted per (key, locale) and exposed on /metrics
 *   2. Malformed payloads, bad key/locale formats and oversized bodies are rejected
 *   3. Distinct series are capped; further keys land in the overflow bucket
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  handleI18nMissingKeyReport,
  MAX_I18N_MISSING_SERIES,
  parseMissingKeyReport,
  resetI18nMissingKeySeriesForTests,
} from "../src/http/i18nMissingKeyTelemetry.js";
import { metrics } from "../src/http/metricsRegistry.js";

let server: Server | undefined;
let baseUrl = "";

async function start(): Promise<void> {
  server = createServer((req, res) => {
    void handleI18nMissingKeyReport(req, res);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
}

function post(body: string, contentType = "text/plain;charset=UTF-8") {
  return fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
}

function promText(): string {
  return metrics.toPrometheusText();
}

beforeEach(async () => {
  resetI18nMissingKeySeriesForTests();
  await start();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

describe("parseMissingKeyReport", () => {
  it("accepts well-formed key and locale", () => {
    expect(parseMissingKeyReport({ key: "emptyState.loans.title", locale: "fr" })).toEqual({
      key: "emptyState.loans.title",
      locale: "fr",
    });
    expect(parseMissingKeyReport({ key: "a-b_c.d", locale: "pt-BR" })).not.toBeNull();
  });

  it("rejects non-objects, bad key characters, and bad locales", () => {
    expect(parseMissingKeyReport(null)).toBeNull();
    expect(parseMissingKeyReport("string")).toBeNull();
    expect(parseMissingKeyReport({ key: "has space", locale: "en" })).toBeNull();
    expect(parseMissingKeyReport({ key: 'quote"', locale: "en" })).toBeNull();
    expect(parseMissingKeyReport({ key: "k".repeat(129), locale: "en" })).toBeNull();
    expect(parseMissingKeyReport({ key: "k", locale: "EN_us" })).toBeNull();
    expect(parseMissingKeyReport({ key: "k" })).toBeNull();
  });
});

describe("POST /api/v1/telemetry/i18n-missing-key", () => {
  it("accepts a valid report with 204 and counts it", async () => {
    const res = await post(JSON.stringify({ key: "gap.key", locale: "fr" }));
    expect(res.status).toBe(204);

    expect(promText()).toContain('qc_i18n_missing_key_total{key="gap.key",locale="fr"}');
  });

  it("increments the same series on repeated reports", async () => {
    const seriesValue = () => {
      const line = promText()
        .split("\n")
        .find((l) => l.startsWith('qc_i18n_missing_key_total{key="repeat.key",locale="fr"}'));
      return line ? Number(line.split(" ").pop()) : 0;
    };
    const before = seriesValue();

    await post(JSON.stringify({ key: "repeat.key", locale: "fr" }));
    await post(JSON.stringify({ key: "repeat.key", locale: "fr" }));

    expect(seriesValue() - before).toBe(2);
  });

  it("rejects invalid JSON with 400", async () => {
    const res = await post("{not json");
    expect(res.status).toBe(400);
  });

  it("rejects a payload with an invalid key with 400 and records nothing", async () => {
    const res = await post(JSON.stringify({ key: 'bad"key', locale: "en" }));
    expect(res.status).toBe(400);
    expect(promText()).not.toContain('bad"key');
  });

  it("rejects an oversized body with 413", async () => {
    const res = await post(JSON.stringify({ key: "k".repeat(5000), locale: "en" }));
    expect(res.status).toBe(413);
  });

  it("buckets keys beyond the series cap into the overflow series", async () => {
    for (let i = 0; i < MAX_I18N_MISSING_SERIES; i++) {
      await post(JSON.stringify({ key: `k${i}`, locale: "en" }));
    }
    await post(JSON.stringify({ key: "one-too-many", locale: "en" }));

    const text = promText();
    expect(text).not.toContain('key="one-too-many"');
    expect(text).toContain('qc_i18n_missing_key_total{key="__overflow__",locale="__overflow__"}');
  });
});
