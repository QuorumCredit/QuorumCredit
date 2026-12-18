import { describe, it, expect } from "vitest";
import { resolveDashboardConfig, DEV_WS_URL } from "../config";

describe("resolveDashboardConfig (#2306)", () => {
  it("fails in production when VITE_WS_URL is missing", () => {
    const result = resolveDashboardConfig({ PROD: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(" ")).toMatch(/VITE_WS_URL is not set/);
    }
  });

  it("treats a blank VITE_WS_URL in production as missing", () => {
    const result = resolveDashboardConfig({ PROD: true, VITE_WS_URL: "   " });
    expect(result.ok).toBe(false);
  });

  it("falls back to localhost in development when VITE_WS_URL is missing", () => {
    const result = resolveDashboardConfig({ PROD: false });
    expect(result).toEqual({
      ok: true,
      config: {
        borrower: "",
        wsUrl: DEV_WS_URL,
        apiKey: undefined,
        apiBaseUrl: "",
        errorReportUrl: undefined,
      },
    });
  });

  it("uses the configured URL in production", () => {
    const result = resolveDashboardConfig({
      PROD: true,
      VITE_WS_URL: "https://events.example.org",
      VITE_BORROWER: "GABC",
      VITE_API_KEY: "key",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.wsUrl).toBe("https://events.example.org");
      expect(result.config.borrower).toBe("GABC");
      expect(result.config.apiKey).toBe("key");
    }
  });

  it("rejects a malformed VITE_WS_URL in any mode", () => {
    const result = resolveDashboardConfig({ PROD: false, VITE_WS_URL: "not a url" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatch(/not a valid URL/);
  });
});
