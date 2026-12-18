import { describe, expect, it } from "vitest";
import { ONBOARDING_STEPS, OnboardingStore } from "../src/onboarding/onboardingStore.js";

// Issue #2290: OnboardingStore must evict stale flows and bound flows per holder.

function completeFlow(store: OnboardingStore, flowId: string, holder: string, now: number): void {
  for (const step of ONBOARDING_STEPS) store.completeStep(flowId, holder, step, now);
  store.complete(flowId, holder, now);
}

describe("OnboardingStore retention", () => {
  it("evicts a completed flow once it is past the retention window", () => {
    const store = new OnboardingStore({ retentionMs: 1000 });
    const flow = store.start("h1", 0);
    completeFlow(store, flow.id, "h1", 0);

    store.start("h2", 5000);

    expect(store.getFlow(flow.id, "h1")).toBeUndefined();
    expect(store.size).toBe(1);
  });

  it("evicts an abandoned in-progress flow that has been idle past the window", () => {
    const store = new OnboardingStore({ retentionMs: 1000 });
    const abandoned = store.start("h1", 0);

    store.start("h2", 5000);

    expect(store.getFlow(abandoned.id, "h1")).toBeUndefined();
    const fresh = store.start("h1", 5001);
    expect(fresh.id).not.toBe(abandoned.id);
  });

  it("keeps a flow that was touched within the window", () => {
    const store = new OnboardingStore({ retentionMs: 1000 });
    const flow = store.start("h1", 0);
    store.completeStep(flow.id, "h1", "profile", 500);

    store.start("h2", 1200);

    expect(store.getFlow(flow.id, "h1")).toBeDefined();
  });

  it("evictExpired reports how many flows were removed", () => {
    const store = new OnboardingStore({ retentionMs: 100 });
    store.start("a", 0);
    store.start("b", 0);
    expect(store.evictExpired(1000)).toBe(2);
    expect(store.size).toBe(0);
  });
});

describe("OnboardingStore per-holder bounds", () => {
  it("allows at most one open flow per holder, even across repeated starts", () => {
    const store = new OnboardingStore();
    const first = store.start("h1", 0);
    const again = store.start("h1", 1);
    expect(again.id).toBe(first.id);
    expect(store.size).toBe(1);
  });

  it("evicts a holder's oldest completed flows beyond maxFlowsPerHolder", () => {
    const store = new OnboardingStore({ maxFlowsPerHolder: 2 });
    const f1 = store.start("h1", 0);
    completeFlow(store, f1.id, "h1", 1);
    const f2 = store.start("h1", 2);
    completeFlow(store, f2.id, "h1", 3);
    const f3 = store.start("h1", 4);

    expect(store.getFlow(f1.id, "h1")).toBeUndefined();
    expect(store.getFlow(f2.id, "h1")).toBeDefined();
    expect(store.getFlow(f3.id, "h1")).toBeDefined();
  });

  it("does not let one holder's cap evict another holder's flows", () => {
    const store = new OnboardingStore({ maxFlowsPerHolder: 1 });
    const other = store.start("h2", 0);
    completeFlow(store, other.id, "h2", 1);
    const a = store.start("h1", 2);
    completeFlow(store, a.id, "h1", 3);
    store.start("h1", 4);

    expect(store.getFlow(other.id, "h2")).toBeDefined();
  });
});
