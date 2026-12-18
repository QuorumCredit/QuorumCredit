/**
 * i18nMissingKeys.test.ts — issue #2308.
 *
 * Covers:
 *   1. Repeated lookups of one missing key warn once (development only)
 *   2. No console warning outside development, but the gap is still reported
 *   3. Each (locale, key) is reported once, even across repeated lookups
 *   4. A failing reporter never breaks translation
 *   5. Browser reporter: no endpoint → no-op; beacon preferred; fetch fallback
 */

import { describe, it, expect, vi } from "vitest";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import en from "../locales/en.json";
import {
  buildBrowserReporter,
  createMissingKeyHandler,
  type MissingKeyReport,
} from "../i18nMissingKeys";

function makeInstance(handler: ReturnType<typeof createMissingKeyHandler>) {
  const instance = i18next.createInstance();
  instance.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
    saveMissing: true,
    saveMissingTo: "current",
    missingKeyHandler: handler,
  });
  return instance;
}

describe("createMissingKeyHandler", () => {
  it("warns once for repeated lookups of the same missing key in development", () => {
    const warn = vi.fn();
    const report = vi.fn();
    const instance = makeInstance(createMissingKeyHandler({ isDev: true, warn, report }));

    instance.t("this.key.does.not.exist");
    instance.t("this.key.does.not.exist");
    instance.t("this.key.does.not.exist");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[i18n] missing key: this.key.does.not.exist (en)");
  });

  it("does not warn outside development", () => {
    const warn = vi.fn();
    const instance = makeInstance(createMissingKeyHandler({ isDev: false, warn, report: vi.fn() }));

    instance.t("missing.in.production");

    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a missing key once even though it is looked up repeatedly", () => {
    const report = vi.fn<(r: MissingKeyReport) => void>();
    const instance = makeInstance(
      createMissingKeyHandler({ isDev: false, warn: vi.fn(), report }),
    );

    instance.t("gap.key");
    instance.t("gap.key");

    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ key: "gap.key", locale: "en" });
  });

  it("reports distinct keys separately", () => {
    const report = vi.fn();
    const instance = makeInstance(
      createMissingKeyHandler({ isDev: false, warn: vi.fn(), report }),
    );

    instance.t("gap.one");
    instance.t("gap.two");

    expect(report).toHaveBeenCalledTimes(2);
  });

  it("does not let a failing reporter break translation", () => {
    const instance = makeInstance(
      createMissingKeyHandler({
        isDev: false,
        warn: vi.fn(),
        report: () => {
          throw new Error("network down");
        },
      }),
    );

    expect(() => instance.t("gap.key")).not.toThrow();
  });
});

describe("buildBrowserReporter", () => {
  it("is a no-op when no endpoint is configured", () => {
    const sendBeacon = vi.fn();
    const reporter = buildBrowserReporter(undefined, { sendBeacon });

    reporter({ key: "k", locale: "en" });

    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it("sends a JSON payload with sendBeacon when available", () => {
    const sendBeacon = vi.fn(() => true);
    const fetchFn = vi.fn();
    const reporter = buildBrowserReporter("https://api.example/telemetry", {
      sendBeacon,
      fetch: fetchFn,
    });

    reporter({ key: "gap.key", locale: "fr" });

    expect(sendBeacon).toHaveBeenCalledWith(
      "https://api.example/telemetry",
      JSON.stringify({ key: "gap.key", locale: "fr" }),
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("falls back to a keepalive fetch when sendBeacon refuses the payload", () => {
    const fetchFn = vi.fn(() => Promise.resolve({}));
    const reporter = buildBrowserReporter("https://api.example/telemetry", {
      sendBeacon: () => false,
      fetch: fetchFn,
    });

    reporter({ key: "gap.key", locale: "en" });

    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.example/telemetry",
      expect.objectContaining({ method: "POST", keepalive: true }),
    );
  });
});
