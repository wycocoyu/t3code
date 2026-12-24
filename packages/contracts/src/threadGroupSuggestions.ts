import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Below this the pass has found nothing to group, so it drops the candidate. */
export const MIN_THREADS_PER_GROUP_SUGGESTION = 2;

/** Upper bound on the threads one proposal may claim, keeping a bad model answer cheap to undo. */
export const MAX_THREADS_PER_GROUP_SUGGESTION = 8;

/** Proposals one background pass may publish. Extra candidates are dropped, never queued. */
export const MAX_GROUP_SUGGESTIONS_PER_PASS = 4;

/**
 * A wrong proposal costs more than a missed one, so the pass drops anything below this confidence.
 * Single tuning knob: raise it to make proposals rarer, never lower it below a real signal.
 */
export const MIN_GROUP_SUGGESTION_CONFIDENCE = 0.6;

/** The evidence line is one short sentence, so it fits a sidebar card without truncation. */
export const GROUP_SUGGESTION_REASON_MAX_LENGTH = 200;

/** Same constraints as `ThreadGroup.name`: one line, and short enough to be a group label. */
const SuggestionGroupName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(80),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);

/**
 * One thread listed twice is not a group of two. Anything counting the list, such as the sidebar's member
 * count, would overstate it, and an id derived from it would name a different group than the same set once.
 */
const isDistinctThreadIds = Schema.makeFilter(
  (threadIds: ReadonlyArray<ThreadId>) => new Set(threadIds).size === threadIds.length,
  { expected: "an array without a repeated thread id" },
);

/**
 * A proposal to group threads, written by a background pass and acted on only by a human.
 *
 * `id` must be derived from `threadIds` alone, never from the pass that found them: a dismissal is
 * remembered by id, so re-deriving it would offer the same proposal again on the next run.
 */
export const ThreadGroupSuggestion = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-zA-Z0-9_-]+$/)),
  name: SuggestionGroupName,
  threadIds: Schema.Array(ThreadId).check(
    Schema.isMinLength(MIN_THREADS_PER_GROUP_SUGGESTION),
    Schema.isMaxLength(MAX_THREADS_PER_GROUP_SUGGESTION),
    isDistinctThreadIds,
  ),
  reason: TrimmedNonEmptyString.check(
    Schema.isMaxLength(GROUP_SUGGESTION_REASON_MAX_LENGTH),
    Schema.isPattern(/^[^\p{Cc}]+$/u),
  ),
  confidence: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
  suggestedAt: IsoDateTime,
});
export type ThreadGroupSuggestion = typeof ThreadGroupSuggestion.Type;

/** The wire form of a suggestion id, so a command can name one without carrying the proposal. */
export const ThreadGroupSuggestionId = ThreadGroupSuggestion.fields.id;
export type ThreadGroupSuggestionId = typeof ThreadGroupSuggestionId.Type;
