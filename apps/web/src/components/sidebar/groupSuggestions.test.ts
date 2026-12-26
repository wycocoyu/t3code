import { describe, expect, it } from "vite-plus/test";
import type { ThreadGroupSuggestion } from "@t3tools/contracts/threadGroupSuggestions";

import { groupSuggestionAffordances } from "./groupSuggestions";

const suggestion = (
  id: string,
  threadIds: readonly string[],
  overrides?: Partial<ThreadGroupSuggestion>,
): ThreadGroupSuggestion => ({
  id,
  name: `Proposal ${id}`,
  threadIds: threadIds as never,
  reason: "Both threads are editing the same files.",
  confidence: 0.8,
  suggestedAt: "2026-12-24T10:00:00.000Z",
  ...overrides,
});

const rowsCarrying = (entries: ReadonlyArray<readonly [string, ThreadGroupSuggestion | null]>) =>
  new Map(entries.map(([key, value]) => [key, { groupSuggestion: value }]));

describe("groupSuggestionAffordances", () => {
  it("writes one proposal to one row however many members it names", () => {
    const shared = suggestion("a", ["t1", "t2", "t3"]);
    const hosts = groupSuggestionAffordances({
      orderedKeys: ["k1", "k2", "k3"],
      rows: rowsCarrying([
        ["k1", shared],
        ["k2", shared],
        ["k3", shared],
      ]),
      focusedKey: null,
    });
    expect([...hosts.keys()]).toEqual(["k1"]);
    expect(hosts.get("k1")?.memberCount).toBe(3);
    expect(hosts.get("k1")?.offscreenCount).toBe(0);
  });

  it("moves the line to the row the user is looking at", () => {
    const shared = suggestion("a", ["t1", "t2"]);
    const hosts = groupSuggestionAffordances({
      orderedKeys: ["k1", "k2", "k3"],
      rows: rowsCarrying([
        ["k1", shared],
        ["k2", shared],
      ]),
      focusedKey: "k2",
    });
    expect([...hosts.keys()]).toEqual(["k2"]);
  });

  it("counts a member whose row is hidden by a collapsed group instead of hiding it", () => {
    const shared = suggestion("a", ["t1", "t2", "t3", "t4"]);
    const hosts = groupSuggestionAffordances({
      orderedKeys: ["k1", "k2"],
      rows: rowsCarrying([
        ["k1", shared],
        ["k2", shared],
      ]),
      focusedKey: null,
    });
    const affordance = hosts.get("k1");
    expect(affordance?.memberCount).toBe(4);
    expect(affordance?.offscreenCount).toBe(2);
  });

  it("keeps separate proposals separate and leaves unproposed rows alone", () => {
    const hosts = groupSuggestionAffordances({
      orderedKeys: ["k1", "k2", "k3"],
      rows: rowsCarrying([
        ["k1", suggestion("a", ["t1", "t2"])],
        ["k2", suggestion("b", ["t3", "t4"])],
        ["k3", null],
      ]),
      focusedKey: null,
    });
    expect([...hosts.entries()].map(([key, value]) => [key, value.suggestion.id])).toEqual([
      ["k1", "a"],
      ["k2", "b"],
    ]);
  });

  it("lists nothing when no row carries a proposal", () => {
    const hosts = groupSuggestionAffordances({
      orderedKeys: ["k1", "k2"],
      rows: rowsCarrying([
        ["k1", null],
        ["k2", null],
      ]),
      focusedKey: "k1",
    });
    expect(hosts.size).toBe(0);
  });
});
