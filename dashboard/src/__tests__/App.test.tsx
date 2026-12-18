import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

// The loan dashboard opens a socket on mount; the navigation test only needs
// the shell, so the socket hook is replaced with a no-op.
vi.mock("../useLoanSocket", () => ({ useLoanSocket: () => undefined }));

import App from "../App";

const zeroData = {
  holderId: "holder-1",
  generatedAt: 0,
  credentialStats: {
    totalCredentials: 0,
    activeCredentials: 0,
    expiredCredentials: 0,
    revokedCredentials: 0,
    byType: {},
  },
  verificationStats: {
    totalVerifications: 0,
    verifiedCount: 0,
    pendingCount: 0,
    rejectedCount: 0,
    verificationRate: 0,
    reVerificationRequired: 0,
  },
  topCredentialTypes: [],
  verificationScoreTrend: [],
  reVerificationAlert: { needsReVerification: 0, credentialsNeedingAction: [] },
  healthScore: 100,
};

const renderApp = () =>
  render(<App borrower="" wsUrl="http://ws.test" apiBaseUrl="http://api.test" />);

describe("App navigation (#2305)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("offers a Credential Analytics tab next to the loan view", () => {
    renderApp();
    expect(screen.getByRole("tab", { name: "Loans" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Credential Analytics" })).toBeTruthy();
  });

  it("renders the credential analytics view after navigating to its tab", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => zeroData }));
    vi.stubGlobal("fetch", fetchMock);
    renderApp();

    fireEvent.click(screen.getByRole("tab", { name: "Credential Analytics" }));
    expect(screen.getByRole("tab", { name: "Credential Analytics" }).getAttribute("aria-selected")).toBe("true");

    fireEvent.change(screen.getByLabelText("Holder ID"), { target: { value: " holder-1 " } });
    fireEvent.click(screen.getByRole("button", { name: "Load" }));

    expect(await screen.findByText(/Last updated/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://api.test/analytics/credentials/holder-1",
      expect.anything(),
    );
  });

  it("prompts for a holder ID instead of fetching when none is entered", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderApp();
    fireEvent.click(screen.getByRole("tab", { name: "Credential Analytics" }));
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(screen.getByText(/Enter a holder ID/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
