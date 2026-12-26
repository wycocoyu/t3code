// oxlint-disable effecttsgo/node-builtin-import -- a proposal id hashes the thread ids it names, so the same set always derives the same id
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  type IsoDateTime,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  GROUP_SUGGESTION_REASON_MAX_LENGTH,
  MAX_GROUP_SUGGESTIONS_PER_PASS,
  MAX_THREADS_PER_GROUP_SUGGESTION,
  MIN_GROUP_SUGGESTION_CONFIDENCE,
  MIN_THREADS_PER_GROUP_SUGGESTION,
  ThreadGroupSuggestion,
  type ThreadGroupSuggestionId,
} from "@t3tools/contracts/threadGroupSuggestions";
import { type ServerSettingsError } from "@t3tools/contracts/settings";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ThreadGroupSuggestionDismissalRepositoryError } from "../persistence/Errors.ts";
import * as ThreadGroupSuggestionDismissals from "../persistence/ThreadGroupSuggestionDismissals.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import {
  groupSuggestionCandidate,
  groupSuggestionPassDue,
  MAX_THREADS_PER_GROUP_SUGGESTION_PASS,
} from "./LiveGroupSuggestions.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { groupName } from "./threadGroups.ts";

/** A pass is a hint, so it waits only as long as one short JSON reply should take. */
const PASS_RESPONSE_TIMEOUT = "60 seconds";

/**
 * A seventh text job no provider implements, so it runs through the generic runner, which reads this
 * field only as a log tag and as the key of the output cap (`TextGeneratorCall`). Widening provider-core
 * is not an option: `provider-opencode` restates the six names as its own literal union.
 */
const asRunnerOperation = (operation: string): TextGenerationOperations.Operation =>
  operation as TextGenerationOperations.Operation;

const GROUP_THREADS_OPERATION = asRunnerOperation("groupThreads");

/** A group label is a sidebar line. Same ceiling as `ThreadGroup.name`, which the schema cannot say. */
const GROUP_NAME_MAX_LENGTH = 80;

const decodeSuggestion = Schema.decodeUnknownOption(ThreadGroupSuggestion);

/**
 * What the model may answer: a proposed label, the ids it grouped, one line of evidence, and how sure it
 * is. It names no proposal and no group, because both are derived here.
 */
const GroupProposals = Schema.Struct({
  groups: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      threadIds: Schema.Array(Schema.String),
      reason: Schema.String,
      confidence: Schema.Number,
    }),
  ),
});
type GroupProposal = (typeof GroupProposals.Type.groups)[number];

/**
 * The id of a proposal, derived only from the threads it names. Dismissals are remembered by id, so an
 * id drawn from the pass that found them, or from anything else that changes between runs, would offer a
 * refused proposal again.
 */
export function suggestionIdFor(threadIds: ReadonlyArray<string>): ThreadGroupSuggestionId {
  // Deduplicated before hashing, so a refusal recorded for one set of threads suppresses that set
  // however the model ordered or repeated it.
  const distinct = Array.from(new Set(threadIds)).toSorted();
  const digest = NodeCrypto.createHash("sha256")
    .update(distinct.join("|"))
    .digest("hex")
    .slice(0, 32);
  return `gs-${digest}`;
}

/** One pass, one prompt. The model reads titles, never message bodies, so no conversation leaves. */
function buildPrompt(
  projectTitle: string,
  threads: ReadonlyArray<{ readonly id: string; readonly title: string }>,
): string {
  return [
    `Group the threads of the project "${projectTitle}" that a person would want side by side, such as several open threads about one feature, one bug, or one refactor.`,
    "",
    "Threads:",
    ...threads.map((thread) => `- ${thread.id}: ${thread.title}`),
    "",
    "Reply with a JSON object only, in this shape:",
    '{"groups":[{"name":"<short label>","threadIds":["<thread id>"],"reason":"<one sentence>","confidence":<0 to 1>}]}',
    "",
    "Rules:",
    "- Use only thread ids from the list above, exactly as written. Never invent one.",
    `- Each group holds ${MIN_THREADS_PER_GROUP_SUGGESTION} to ${MAX_THREADS_PER_GROUP_SUGGESTION} threads, and a thread belongs to at most one group.`,
    "- Keep each label short, on a single line.",
    `- Keep each reason to one sentence under ${GROUP_SUGGESTION_REASON_MAX_LENGTH} characters, saying what the threads share.`,
    '- Report how sure you are from 0 to 1. Be conservative: `"groups": []` is a good answer.',
  ].join("\n");
}

export class ThreadGroupSuggestionService extends Context.Service<
  ThreadGroupSuggestionService,
  {
    /** One read of one project. Publishes proposals, and never a group. */
    readonly runPass: (input: {
      readonly projectId: ProjectId;
      readonly requestId: CommandId;
    }) => Effect.Effect<
      void,
      | OrchestratorV2Error
      | ProjectStore.ProjectStoreV2Error
      | ServerSettingsError
      | TextGenerationError
      | ThreadGroupSuggestionDismissalRepositoryError
    >;
    /** Remembers a refusal, so the same set of threads is not offered again. */
    readonly recordDismissal: (input: {
      readonly suggestionId: ThreadGroupSuggestionId;
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly dismissedAt: IsoDateTime;
    }) => Effect.Effect<void, ThreadGroupSuggestionDismissalRepositoryError>;
  }
>()("t3/orchestration-v2/ThreadGroupSuggestionService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const dismissals =
    yield* ThreadGroupSuggestionDismissals.ThreadGroupSuggestionDismissalRepository;

  /**
   * Keeps only what the pass may publish. A proposal is dropped whole rather than repaired: a wrong one
   * costs more than a missed one, and every rule here was stated to the model before the call.
   */
  const toSuggestion = (
    proposal: GroupProposal,
    offered: ReadonlyMap<string, ThreadId>,
    suggestedAt: IsoDateTime,
  ): ThreadGroupSuggestion | undefined => {
    const threadIds = proposal.threadIds
      .map((id) => offered.get(id))
      .filter((id): id is ThreadId => id !== undefined);
    const name = proposal.name.trim();
    if (
      // An id the pass never offered, or a count outside the limits, says the answer is not trustworthy.
      proposal.threadIds.length < MIN_THREADS_PER_GROUP_SUGGESTION ||
      proposal.threadIds.length > MAX_THREADS_PER_GROUP_SUGGESTION ||
      threadIds.length !== proposal.threadIds.length ||
      // A repeated id would group one thread and still be counted as a pair by anything reading the list.
      new Set(proposal.threadIds).size !== proposal.threadIds.length ||
      proposal.confidence < MIN_GROUP_SUGGESTION_CONFIDENCE ||
      name.length === 0 ||
      name.length > GROUP_NAME_MAX_LENGTH ||
      /\p{Cc}/u.test(name)
    ) {
      return undefined;
    }
    return Option.getOrUndefined(
      decodeSuggestion({
        id: suggestionIdFor(threadIds.map(String)),
        name: groupName(name),
        threadIds,
        reason: proposal.reason,
        confidence: proposal.confidence,
        suggestedAt,
      }),
    );
  };

  const runPass: ThreadGroupSuggestionService["Service"]["runPass"] = Effect.fn(
    "ThreadGroupSuggestionService.runPass",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings;
    if (!groupSuggestionPassDue(settings)) return;

    const project = yield* projects.get(input.projectId);
    if (Option.isNone(project)) {
      yield* Effect.logInfo("Skipped thread grouping: that project is no longer open.", {
        projectId: input.projectId,
      });
      return;
    }

    const snapshot = yield* threads.getShellSnapshot({
      projectId: input.projectId,
      location: "active",
      unsettledOnly: true,
    });
    const candidates = snapshot.threads
      .filter(groupSuggestionCandidate)
      .slice(0, MAX_THREADS_PER_GROUP_SUGGESTION_PASS);
    if (candidates.length < MIN_THREADS_PER_GROUP_SUGGESTION) {
      yield* Effect.logInfo("Skipped thread grouping: too few threads could join a group.", {
        projectId: input.projectId,
        candidates: candidates.length,
      });
      return;
    }
    yield* Effect.logInfo("Running a thread grouping pass.", {
      projectId: input.projectId,
      candidates: candidates.length,
    });

    // The same rule titles follow: a task-specific selection first, else the general text generator.
    const selection =
      settings.threadGroupSuggestionModelSelection ?? settings.textGenerationModelSelection;
    if (selection === null) {
      yield* Effect.logInfo("Skipped thread grouping: no text generation model is selected.", {
        projectId: input.projectId,
      });
      return;
    }
    // Only a saved text generator answers this call. Reaching an agent provider through a runner would
    // run an agent to do a text job, which is exactly the surprise this feature must never cause.
    const runner = yield* textGenerators.runner(selection.instanceId);
    if (runner === undefined) {
      yield* Effect.logInfo(
        "Skipped thread grouping: the selected model is not a text generator.",
        {
          projectId: input.projectId,
          instanceId: selection.instanceId,
        },
      );
      return;
    }

    const offered = new Map<string, ThreadId>(
      candidates.map((thread) => [String(thread.id), thread.id] as const),
    );
    const suggestedAt = DateTime.formatIso(yield* DateTime.now);
    const answered = yield* runner({
      operation: GROUP_THREADS_OPERATION,
      // The call reads no files, but a runner still asks for a working directory. It gets the project's
      // own root rather than a thread's checkout: one answer per project, not one per branch.
      cwd: project.value.workspaceRoot,
      prompt: buildPrompt(
        project.value.title,
        candidates.map((thread) => ({ id: String(thread.id), title: thread.title })),
      ),
      outputSchema: GroupProposals,
      modelSelection: selection,
      responseTimeout: PASS_RESPONSE_TIMEOUT,
    }).pipe(
      // Reported and then failed like any other effect failure, so the outbox still retries it.
      Effect.tapError((error) =>
        Effect.logWarning("Thread grouping model call failed", {
          projectId: input.projectId,
          detail: error.detail,
        }),
      ),
    );

    const dismissed = new Set<string>(yield* dismissals.dismissedIds());
    const claimed = new Set<string>();
    const published: Array<ThreadGroupSuggestion> = [];
    for (const proposal of answered.groups) {
      if (published.length >= MAX_GROUP_SUGGESTIONS_PER_PASS) break;
      const suggestion = toSuggestion(proposal, offered, suggestedAt);
      if (suggestion === undefined || dismissed.has(suggestion.id)) continue;
      // One thread carries one proposal, so a group overlapping one already accepted is dropped.
      if (suggestion.threadIds.some((threadId) => claimed.has(String(threadId)))) continue;
      for (const threadId of suggestion.threadIds) claimed.add(String(threadId));
      published.push(suggestion);
    }
    if (answered.groups.length > 0 && published.length === 0) {
      // A model answer that published nothing is otherwise invisible, and a silent drop costs an hour.
      yield* Effect.logInfo("Thread grouping pass returned nothing it could publish.", {
        projectId: input.projectId,
        returned: answered.groups.length,
      });
    }

    for (const suggestion of published) {
      // One command per member thread, since every command lands on one thread's state. The command id
      // is derived from the proposal and the thread, so a retried pass cannot stack a second proposal.
      yield* Effect.forEach(
        suggestion.threadIds,
        (threadId) =>
          threads
            .dispatch({
              type: "thread.groupSuggestion.set",
              // The pass id is part of the command id, so a later pass can publish again once the rows
              // were cleared, while a retry of this same pass replays instead of stacking a proposal.
              commandId: CommandId.make(
                `${input.requestId}:group-suggestion:set:${suggestion.id}:${threadId}`,
              ),
              threadId,
              suggestion,
            })
            .pipe(
              // A member may have been deleted since the read; the rest of the group still answers.
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to publish a thread grouping proposal", {
                  threadId,
                  suggestionId: suggestion.id,
                  cause,
                }),
              ),
            ),
        { discard: true },
      );
    }
  });

  const recordDismissal: ThreadGroupSuggestionService["Service"]["recordDismissal"] = Effect.fn(
    "ThreadGroupSuggestionService.recordDismissal",
  )(function* (input) {
    yield* dismissals.record({
      suggestionId: input.suggestionId,
      threadIds: input.threadIds,
      dismissedAt: input.dismissedAt,
    });
  });

  return ThreadGroupSuggestionService.of({ runPass, recordDismissal });
});

export const layer = Layer.effect(ThreadGroupSuggestionService, make);
