import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";

import { canShareGroup } from "./threadGroups.ts";

/**
 * How long one project must sit without finishing a thread before a pass reads it. Proposals are a
 * background nicety, so a project whose threads finish in a row is read once, after the last one.
 */
export const GROUP_SUGGESTION_IDLE_DEBOUNCE = Duration.seconds(60);

/**
 * Most rows one pass reads. A bigger project is grouped over several quiet spells rather than in one
 * oversized prompt, and the newest rows are the ones a person is most likely still looking at.
 */
export const MAX_THREADS_PER_GROUP_SUGGESTION_PASS = 40;

/**
 * Whether an idle window should wait at all. Both switches have to be on: the Labs switch owns this
 * feature, and Thread groups owns the sidebar the proposal appears in, so a proposal nobody could
 * accept would be noise rather than a hint.
 */
export function groupSuggestionPassDue(
  settings: Pick<ServerSettings, "threadGroupSuggestionsEnabled" | "threadGroupsEnabled">,
): boolean {
  return settings.threadGroupSuggestionsEnabled && settings.threadGroupsEnabled;
}

/**
 * A row a pass may group: shows no proposal, holds no group, is still open, and can share a group at
 * all. Side chats, delegated rows and workflow steps are refused by `canShareGroup`, as everywhere
 * else that writes a group.
 */
export function groupSuggestionCandidate(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "group"
    | "groupSuggestion"
    | "settledAt"
    | "settledOverride"
    | "lineage"
    | "delegatedFrom"
    | "workflowRun"
  >,
): boolean {
  return (
    canShareGroup(thread) &&
    thread.group == null &&
    thread.groupSuggestion == null &&
    thread.settledOverride !== "settled" &&
    thread.settledAt === null
  );
}
