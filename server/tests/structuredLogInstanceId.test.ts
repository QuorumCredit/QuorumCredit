import { describe, it, expect, afterEach, vi } from "vitest";
import { buildWsAggregateRateLimiter } from "../src/ws/wsAggregateRateLimiter.js";
import { ContractStateMonitor } from "../src/monitoring/contractStateMonitor.js";
import { getInstanceId } from "../src/logging/instanceId.js";

// Issue #2303: these modules log through the structured logger, and every entry carries the instance id.

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Parses every JSON line written to a console spy. */
function entriesFrom(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

describe("structured logging in WS rate limiter and state monitor", () => {
  it("writes the in-process rate limiter warning as a JSON entry with the instance id", () => {
    vi.stubEnv("LOG_LEVEL", "info");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    buildWsAggregateRateLimiter(undefined);

    const entry = entriesFrom(errorSpy).find((e) => e.component === "ws-aggregate-rate-limiter");
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({
      level: "warn",
      instance: getInstanceId(),
      component: "ws-aggregate-rate-limiter",
    });
    expect(String(entry!.message)).toContain("NOT multi-instance-safe");
  });

  it("logs a failing alert listener with the instance id and anomaly context", () => {
    vi.stubEnv("LOG_LEVEL", "info");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    let clock = 1_000;
    const monitor = new ContractStateMonitor({ now: () => clock });
    monitor.watch("total_staked", { nonNegative: true });
    monitor.onAlert(() => {
      throw new Error("listener exploded");
    });

    // The first observation only sets the baseline; the anomaly is raised on the next change.
    monitor.observe("total_staked", 100);
    clock += 1;
    monitor.observe("total_staked", -5);

    const entry = entriesFrom(errorSpy).find((e) => e.component === "contract-state-monitor");
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({
      level: "error",
      message: "alert listener failed",
      instance: getInstanceId(),
      key: "total_staked",
      kind: "negative_value",
      error: "listener exploded",
    });
  });

  it("does not write these entries through console.* directly", () => {
    vi.stubEnv("LOG_LEVEL", "info");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    buildWsAggregateRateLimiter(undefined);

    // The only console.error call is the structured JSON line; there is no raw console.warn.
    expect(warnSpy).not.toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      expect(() => JSON.parse(String(call[0]))).not.toThrow();
    }
  });
});
