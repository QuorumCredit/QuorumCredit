/**
 * i18n.ts — i18next initialisation for the QuorumCredit dashboard.
 *
 * Import this module once at the app entry point (main.tsx / index.tsx) before
 * rendering. Every component can then call `useTranslation()` without any
 * additional setup.
 *
 * Adding a new locale
 * --------------------
 * See docs/adding-a-locale.md for the full walkthrough.
 */

import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import fr from "./locales/fr.json";
import { buildBrowserReporter, createMissingKeyHandler } from "./i18nMissingKeys";

// Issue #2308: warn once per key in development, and report each missing key
// to the backend once so translation gaps are visible in production metrics.
// Set VITE_I18N_REPORT_URL to the server's /api/v1/telemetry/i18n-missing-key URL.
const missingKeyHandler = createMissingKeyHandler({
  isDev: import.meta.env.DEV,
  warn: (message) => console.warn(message),
  report: buildBrowserReporter(import.meta.env.VITE_I18N_REPORT_URL, {
    sendBeacon: typeof navigator !== "undefined" && navigator.sendBeacon
      ? (url, data) => navigator.sendBeacon(url, data)
      : undefined,
    fetch: typeof fetch !== "undefined" ? (url, init) => fetch(url, init) : undefined,
  }),
});

i18n
  .use(initReactI18next)
  .init({
    // Default language
    lng: typeof navigator !== "undefined" ? navigator.language.split("-")[0] : "en",
    fallbackLng: "en",

    // All translations are bundled; no HTTP back-end needed.
    resources: {
      en: { translation: en },
      fr: { translation: fr },
    },

    interpolation: {
      // React already escapes output — no need for i18next escaping.
      escapeValue: false,
    },

    // i18next only invokes missingKeyHandler when saveMissing is enabled.
    // "current" reports against the active locale rather than the fallback.
    saveMissing: true,
    saveMissingTo: "current",
    missingKeyHandler,
  });

export default i18n;
