import { describe, expect, it } from "vite-plus/test";

import { resolveSidebarEnvironmentLabel } from "./sidebarRowLayout";

const labels = (entries: ReadonlyArray<readonly [string, string]>) => new Map(entries);

describe("resolveSidebarEnvironmentLabel", () => {
  it("hides the device on a single machine by default", () => {
    const environmentLabelById = labels([["local", "This Mac"]]);
    expect(resolveSidebarEnvironmentLabel(environmentLabelById, "local", false)).toBeNull();
  });

  it("shows the device on a single machine when the toggle is on", () => {
    const environmentLabelById = labels([["local", "This Mac"]]);
    expect(resolveSidebarEnvironmentLabel(environmentLabelById, "local", true)).toBe("This Mac");
  });

  it("shows the device across two machines even with the toggle off", () => {
    const environmentLabelById = labels([
      ["local", "This Mac"],
      ["remote", "Studio Mac"],
    ]);
    expect(resolveSidebarEnvironmentLabel(environmentLabelById, "remote", false)).toBe(
      "Studio Mac",
    );
  });

  it("returns nothing for an environment with no label", () => {
    const environmentLabelById = labels([
      ["local", "This Mac"],
      ["remote", "Studio Mac"],
    ]);
    expect(resolveSidebarEnvironmentLabel(environmentLabelById, "gone", false)).toBeNull();
  });
});
