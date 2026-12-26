import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("offers one answer for each of a thread's grouping proposal", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      grouped: false,
      groupSuggestion: { id: "s7", name: "Auth rework" },
      confirmsDelete: false,
    });
    expect(
      items
        .filter((item) => item.id.startsWith("group-suggestion-"))
        .map((item) => [item.id, item.label]),
    ).toEqual([
      ["group-suggestion-accept", 'Group as "Auth rework"'],
      ["group-suggestion-dismiss", "Ignore this grouping proposal"],
    ]);
  });

  it("leaves the proposal answers out when the thread carries no proposal", () => {
    for (const groupSuggestion of [undefined, null]) {
      const items = buildSidebarThreadMenuItems({
        ...baseState,
        grouped: false,
        groupSuggestion,
        confirmsDelete: false,
      });
      expect(items.some((item) => item.id.startsWith("group-suggestion-"))).toBe(false);
    }
  });

  it("disables the proposal answers without the operate scope", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      grouped: false,
      groupSuggestion: { id: "s7", name: "Auth rework" },
      confirmsDelete: false,
    });
    expect(
      items
        .filter((item) => item.id.startsWith("group-suggestion-"))
        .map((item) => [item.id, item.disabled]),
    ).toEqual([
      ["group-suggestion-accept", true],
      ["group-suggestion-dismiss", true],
    ]);
  });

  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("lists the group action at the top level instead of only under Organize", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      grouped: false,
      canMoveWorkspace: true,
      canTurnIntoProject: true,
      confirmsDelete: false,
    });
    expect(items.filter((item) => item.id === "group").map((item) => item.label)).toEqual([
      "Add to group…",
    ]);
    expect(items.find((item) => item.id === "organize")?.children?.map((item) => item.id)).toEqual([
      "move-workspace",
      "turn-into-project",
    ]);
  });

  it("lists moving and leaving the group at the top level for a grouped thread", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      grouped: true,
      canMoveWorkspace: true,
      confirmsDelete: false,
    });
    const groupActions = items.filter((item) => item.id === "group" || item.id === "ungroup");
    expect(groupActions.map((item) => [item.id, item.label])).toEqual([
      ["group", "Move to group…"],
      ["ungroup", "Remove from group"],
    ]);
  });

  it("leaves group actions out while thread groups are off", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canMoveWorkspace: true,
      confirmsDelete: false,
    });
    expect(items.some((item) => item.id === "group" || item.id === "ungroup")).toBe(false);
    expect(items.some((item) => item.id === "organize")).toBe(false);
    expect(items.map((item) => item.id)).toContain("move-workspace");
  });
});
