import React from "react";
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import ConfigError from "../ConfigError";

describe("ConfigError (#2306)", () => {
  it("shows each configuration problem in a visible alert", () => {
    render(<ConfigError errors={["VITE_WS_URL is not set."]} />);
    expect(screen.getByRole("alert", { name: "Dashboard configuration error" })).toBeTruthy();
    expect(screen.getByText("VITE_WS_URL is not set.")).toBeTruthy();
  });
});
