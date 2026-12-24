import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { CommandId, ThreadId } from "./baseSchemas.ts";
import {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "./orchestrationV2.ts";
import { ServerSettings, ServerSettingsPatch } from "./settings.ts";
import {
  MAX_THREADS_PER_GROUP_SUGGESTION,
  ThreadGroupSuggestion,
} from "./threadGroupSuggestions.ts";

const decodeShell = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadShell));
const decodeThread = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2AppThread));
const decodeCommand = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2Command));
const decodeSuggestion = Schema.decodeUnknownSync(ThreadGroupSuggestion);
const encodeSuggestion = Schema.encodeSync(ThreadGroupSuggestion);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

const suggestion = {
  id: "grp_a1b2c3d4e5",
  name: "Grouping pass",
  threadIds: ["thread:alpha", "thread:beta"],
  reason: "Both threads edit the same sidebar component.",
  confidence: 0.8,
  suggestedAt: "2026-12-24T00:00:00.000Z",
};

// A thread row as written before grouping proposals existed: no `groupSuggestion` key at all.
const makeThreadRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  createdBy: "user",
  creationSource: "web",
  id: "thread:alpha",
  projectId: "project:alpha-workspace",
  title: "Ship the grouping pass",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4-codex" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  pullRequests: [],
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread:alpha" },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestRunStopRequested: false,
  latestRunBackgroundWake: false,
  latestRunQuiet: false,
  activeRunId: null,
  activityRunStartedAt: null,
  activityRunStatus: null,
  blockedOnThreadWait: false,
  status: "idle",
  lastError: null,
  lastErrorClass: null,
  lastErrorCode: null,
  usageLimitResetAt: null,
  pendingRuntimeRequest: null,
  pendingGuestMessageCount: 0,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  providerInstanceHistory: [],
  goal: null,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  unsettledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  limitRecovery: null,
  pinnedAt: null,
  autoSettleDisabledAt: null,
  pinOrderKey: null,
  lastVisitedAt: null,
  opens: null,
  titleRegeneration: null,
  lastTitleRegeneration: null,
  deletedAt: null,
  ...overrides,
});

describe("ThreadGroupSuggestion", () => {
  it("round-trips a proposal naming its members", () => {
    const decoded = decodeSuggestion(suggestion);
    expect(decoded.threadIds).toEqual([
      ThreadId.make("thread:alpha"),
      ThreadId.make("thread:beta"),
    ]);
    expect(encodeSuggestion(decoded)).toEqual(suggestion);
  });

  it.each([
    ["below zero", -0.01],
    ["above one", 1.01],
    ["not a number", Number.NaN],
  ])("rejects a confidence %s", (_label, confidence) => {
    expect(() => decodeSuggestion({ ...suggestion, confidence })).toThrow();
  });

  it("rejects a proposal that groups fewer than two threads", () => {
    expect(() => decodeSuggestion({ ...suggestion, threadIds: [] })).toThrow();
    expect(() => decodeSuggestion({ ...suggestion, threadIds: ["thread:alpha"] })).toThrow();
  });

  it("rejects a thread listed twice, which is one thread rather than a group of two", () => {
    expect(() =>
      decodeSuggestion({ ...suggestion, threadIds: ["thread:alpha", "thread:alpha"] }),
    ).toThrow();
    expect(() =>
      decodeSuggestion({
        ...suggestion,
        threadIds: ["thread:beta", "thread:beta", "thread:alpha"],
      }),
    ).toThrow();
    expect(() =>
      decodeSuggestion({ ...suggestion, threadIds: ["thread:alpha", "thread:beta"] }),
    ).not.toThrow();
  });

  it("rejects more members than one proposal may claim", () => {
    const threadIds = Array.from(
      { length: MAX_THREADS_PER_GROUP_SUGGESTION + 1 },
      (_, index) => `thread:${index}`,
    );
    expect(() => decodeSuggestion({ ...suggestion, threadIds })).toThrow();
  });

  it("rejects a name spanning lines, which no group label can hold", () => {
    expect(() => decodeSuggestion({ ...suggestion, name: "two\nlines" })).toThrow();
  });
});

describe("thread payloads", () => {
  it("decodes a row written before the field existed", () => {
    expect("groupSuggestion" in decodeShell(makeThreadRow())).toBe(false);
    expect("groupSuggestion" in decodeThread(makeThreadRow())).toBe(false);
  });

  it("round-trips an explicit null", () => {
    expect(decodeShell(makeThreadRow({ groupSuggestion: null })).groupSuggestion).toBeNull();
    expect(decodeThread(makeThreadRow({ groupSuggestion: null })).groupSuggestion).toBeNull();
  });

  it("reads back the proposal attached to the thread", () => {
    const decoded = decodeShell(makeThreadRow({ groupSuggestion: suggestion }));
    expect(decoded.groupSuggestion?.id).toBe(suggestion.id);
    expect(decoded.groupSuggestion?.threadIds).toEqual(
      suggestion.threadIds.map((id) => ThreadId.make(id)),
    );
  });
});

describe("grouping proposal commands", () => {
  it.each(["thread.groupSuggestion.accept", "thread.groupSuggestion.dismiss"])(
    "%s names only the proposal a human answered",
    (type) => {
      const decoded = decodeCommand({
        type,
        commandId: "command:group-answer",
        threadId: "thread:alpha",
        suggestionId: suggestion.id,
      });
      expect(decoded.type).toBe(type);
    },
  );

  it("rejects an answer that names no proposal", () => {
    expect(() =>
      decodeCommand({
        type: "thread.groupSuggestion.accept",
        commandId: "command:group-answer",
        threadId: "thread:alpha",
      }),
    ).toThrow();
  });

  it("keeps writing a proposal off the client command channel", () => {
    // Internal commands reach the reducer typed rather than decoded, since the pass builds them.
    const setCommand: OrchestrationV2ServerCommand = {
      type: "thread.groupSuggestion.set",
      commandId: CommandId.make("command:group-suggest"),
      threadId: ThreadId.make("thread:alpha"),
      suggestion: decodeSuggestion(suggestion),
    };
    expect(setCommand.type).toBe("thread.groupSuggestion.set");
    expect(() =>
      decodeCommand({
        type: "thread.groupSuggestion.set",
        commandId: "command:group-suggest",
        threadId: "thread:alpha",
        suggestion,
      }),
    ).toThrow();
  });
});

describe("ServerSettings", () => {
  it("defaults the Labs switch off and the model to inherit", () => {
    const settings = decodeServerSettings({});
    expect(settings.threadGroupSuggestionsEnabled).toBe(false);
    expect(settings.threadGroupSuggestionModelSelection).toBeNull();
  });

  it("accepts both keys in a patch", () => {
    const patch = decodeServerSettingsPatch({
      threadGroupSuggestionsEnabled: true,
      threadGroupSuggestionModelSelection: { instanceId: "codex", model: "gpt-5.4-codex" },
    });
    expect(patch.threadGroupSuggestionsEnabled).toBe(true);
    expect(patch.threadGroupSuggestionModelSelection?.model).toBe("gpt-5.4-codex");
  });

  it("clears the model back to inherit", () => {
    const patch = decodeServerSettingsPatch({ threadGroupSuggestionModelSelection: null });
    expect(patch.threadGroupSuggestionModelSelection).toBeNull();
  });
});
