import { describe, it, expect, vi, afterEach } from "vitest";
import { reportCaughtError, sanitizeError } from "../errorReporting";

const STACK = "    at BrokenWidget (http://localhost:5173/src/BrokenWidget.tsx:12:3)";

function makeError(message = "boom") {
  const err = new Error(message);
  err.stack = `Error: ${message}\n${STACK}`;
  return err;
}

describe("reportCaughtError (#2307)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs the full component stack in development", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const componentStack = "\n    in BrokenWidget (at App.tsx:5)";
    reportCaughtError(
      { source: "ErrorBoundary", error: makeError(), componentStack },
      { isDev: true },
    );
    expect(spy).toHaveBeenCalledWith(
      "[ErrorBoundary] Caught render error:",
      expect.any(Error),
      componentStack,
    );
  });

  it("omits the component stack from production logging", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    reportCaughtError(
      {
        source: "DashboardErrorBoundary",
        error: makeError(),
        componentStack: "\n    in BrokenWidget (at App.tsx:5)",
      },
      { isDev: false },
    );
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toContain("componentStack");
    expect(logged).not.toContain("BrokenWidget");
    expect(logged).not.toContain("in BrokenWidget");
    expect(logged).not.toContain("BrokenWidget.tsx");
    expect(logged).toContain("DashboardErrorBoundary");
  });

  it("posts a sanitized report without the stack when an endpoint is configured", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn();
    reportCaughtError(
      {
        source: "LoanCardErrorBoundary",
        error: makeError("failed to load http://internal.example/api/key=abc"),
        componentStack: "\n    in BrokenWidget",
      },
      { isDev: false, endpoint: "https://metrics.example/errors", send },
    );
    expect(send).toHaveBeenCalledTimes(1);
    const [url, body] = send.mock.calls[0];
    expect(url).toBe("https://metrics.example/errors");
    const payload = JSON.parse(body);
    expect(payload).toEqual({
      source: "LoanCardErrorBoundary",
      name: "Error",
      message: "failed to load [url]",
      timestamp: expect.any(String),
    });
    expect(body).not.toContain("stack");
    expect(body).not.toContain("BrokenWidget");
  });

  it("does not send anything in production when no endpoint is configured", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn();
    reportCaughtError({ source: "ErrorBoundary", error: makeError() }, { isDev: false, send });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("sanitizeError", () => {
  it("removes file paths and truncates long messages", () => {
    const long = "x".repeat(500);
    const out = sanitizeError(new Error(`${long} at /home/user/app/src/file.tsx`));
    expect(out.message.length).toBeLessThanOrEqual(201);
    expect(out.message).not.toContain("/home/user");
  });
});
