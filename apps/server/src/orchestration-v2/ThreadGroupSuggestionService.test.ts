import { assert, describe, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ThreadGroupSuggestion } from "@t3tools/contracts/threadGroupSuggestions";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadGroupSuggestionService from "./ThreadGroupSuggestionService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:group-suggestions");
const created = "2026-06-20T00:00:00.000Z";
const modelSelection = {
  instanceId: ProviderInstanceId.make("generator-1"),
  model: "small-model",
};

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in grouping tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const passSettings = {
  threadGroupsEnabled: true,
  threadGroupSuggestionsEnabled: true,
  textGenerationModelSelection: modelSelection,
};

/** One proposed group, in the shape the model is asked to answer with. */
function groupsReply(...groups: Array<{ ids: ReadonlyArray<string>; confidence: number }>) {
  return () => ({
    groups: groups.map((group) => ({
      name: "Grouping work",
      threadIds: [...group.ids],
      reason: "Both threads are open work on the same feature.",
      confidence: group.confidence,
    })),
  });
}

function makeGenerator(reply: () => unknown) {
  const calls: Array<TextGenerationOperations.Request<Schema.Top>> = [];
  const runner: TextGenerationOperations.Runner = (request) => {
    calls.push(request as TextGenerationOperations.Request<Schema.Top>);
    // The fake answers with the fixture in the shape the pass asked for. Every field of it is validated
    // by the pass itself, so a wrong fixture fails a test rather than hiding in this stub.
    return Effect.succeed(reply() as typeof request.outputSchema.Type);
  };
  return { calls, runner };
}

function makeHarness(
  options: {
    readonly reply?: () => unknown;
    readonly settings?: object;
    /** Stands in for a selection naming an agent provider, which no text generator runner serves. */
    readonly noRunner?: boolean;
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const generator = makeGenerator(options.reply ?? groupsReply());
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-group-suggestions" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGenerators: {
        runner: () => Effect.succeed(options.noRunner === true ? undefined : generator.runner),
      },
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: created,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Grouping",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt: created,
          updatedAt: created,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));

  return {
    calls: generator.calls,
    layer: Layer.mergeAll(layerOrchestrator, layerProject),
  };
}

function createThread(command: string, thread: string) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(command),
      threadId,
      projectId,
      title: "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function shellOf(threadId: ThreadId) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return yield* Effect.die(new Error(`Thread ${threadId} has no shell.`));
    return shell;
  });
}

const runPass = (requestId: string) =>
  Effect.gen(function* () {
    const service = yield* ThreadGroupSuggestionService.ThreadGroupSuggestionService;
    yield* service.runPass({ projectId, requestId: CommandId.make(requestId) });
  });

function proposalOf(threadIds: ReadonlyArray<ThreadId>): ThreadGroupSuggestion {
  const sorted = threadIds.map(String).toSorted();
  return {
    id: `gs-${sorted.join("|").length.toString(16).padStart(32, "0")}`,
    name: "Grouping work",
    threadIds: [...threadIds],
    reason: "Both threads are open work on the same feature.",
    confidence: 0.9,
    suggestedAt: created,
  };
}

type ThreadGroupLike = { readonly id: string; readonly name: string };

describe("ThreadGroupSuggestionService", () => {
  it.effect("the gate being off leaves the pass inert", () => {
    const harness = makeHarness({
      settings: { ...passSettings, threadGroupSuggestionsEnabled: false },
      reply: groupsReply({ ids: ["thread:a", "thread:b"], confidence: 0.9 }),
    });
    return Effect.gen(function* () {
      const threadA = yield* createThread("gate:create:a", "thread:a");
      const threadB = yield* createThread("gate:create:b", "thread:b");
      yield* runPass("gate:pass");

      assert.equal(harness.calls.length, 0);
      const a = yield* shellOf(threadA);
      const b = yield* shellOf(threadB);
      assert.equal(a.groupSuggestion, undefined);
      assert.equal(b.groupSuggestion, undefined);
      assert.equal(a.group, undefined);
      assert.equal(b.group, undefined);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("drops a proposal naming a thread it was never offered", () => {
    const harness = makeHarness({
      settings: passSettings,
      reply: groupsReply({ ids: ["thread:a", "thread:ghost"], confidence: 0.95 }),
    });
    return Effect.gen(function* () {
      const threadA = yield* createThread("subset:create:a", "thread:a");
      const threadB = yield* createThread("subset:create:b", "thread:b");
      yield* runPass("subset:pass");

      // The pass asked once, and nothing it was told is allowed to reach a row.
      assert.equal(harness.calls.length, 1);
      assert.equal((yield* shellOf(threadA)).groupSuggestion, undefined);
      assert.equal((yield* shellOf(threadB)).groupSuggestion, undefined);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("drops a proposal below the confidence floor and keeps one at it", () => {
    const harness = makeHarness({
      settings: passSettings,
      reply: groupsReply(
        { ids: ["thread:low1", "thread:low2"], confidence: 0.59 },
        { ids: ["thread:keep1", "thread:keep2"], confidence: 0.6 },
      ),
    });
    return Effect.gen(function* () {
      const low1 = yield* createThread("floor:create:low1", "thread:low1");
      const low2 = yield* createThread("floor:create:low2", "thread:low2");
      const keep1 = yield* createThread("floor:create:keep1", "thread:keep1");
      const keep2 = yield* createThread("floor:create:keep2", "thread:keep2");
      yield* runPass("floor:pass");

      // One answer, two groups: the floor is the only difference between them.
      assert.equal(harness.calls.length, 1);
      assert.equal((yield* shellOf(low1)).groupSuggestion, undefined);
      assert.equal((yield* shellOf(low2)).groupSuggestion, undefined);
      const kept = yield* shellOf(keep1);
      assert.equal(kept.groupSuggestion?.confidence, 0.6);
      assert.equal((yield* shellOf(keep2)).groupSuggestion?.id, kept.groupSuggestion?.id);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a selection no text generator serves leaves every row as it was", () => {
    const harness = makeHarness({
      settings: passSettings,
      noRunner: true,
      reply: groupsReply({ ids: ["thread:n1", "thread:n2"], confidence: 0.95 }),
    });
    return Effect.gen(function* () {
      const threadN1 = yield* createThread("norunner:create:n1", "thread:n1");
      const threadN2 = yield* createThread("norunner:create:n2", "thread:n2");
      const before = yield* shellOf(threadN1);
      yield* runPass("norunner:pass");

      // Reading the selection is the last gate, so the model is never asked and nothing is written.
      // The branch also logs why, which no assertion here covers: the harness pins logs to Error.
      assert.equal(harness.calls.length, 0);
      const after = yield* shellOf(threadN1);
      assert.equal(after.groupSuggestion, undefined);
      assert.equal((yield* shellOf(threadN2)).groupSuggestion, undefined);
      assert.equal(after.group, before.group);
      assert.equal(
        DateTime.toEpochMillis(after.updatedAt),
        DateTime.toEpochMillis(before.updatedAt),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("drops a proposal that names one thread twice", () => {
    const harness = makeHarness({
      settings: passSettings,
      reply: groupsReply({ ids: ["thread:d1", "thread:d1"], confidence: 0.95 }),
    });
    return Effect.gen(function* () {
      const threadD1 = yield* createThread("dup:create:d1", "thread:d1");
      const threadD2 = yield* createThread("dup:create:d2", "thread:d2");
      yield* runPass("dup:pass");

      // Two of the same thread is not a group: it would read as a pair and group one row on accept.
      assert.equal(harness.calls.length, 1);
      assert.equal((yield* shellOf(threadD1)).groupSuggestion, undefined);
      assert.equal((yield* shellOf(threadD2)).groupSuggestion, undefined);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never offers a dismissed proposal again", () => {
    const harness = makeHarness({
      settings: passSettings,
      reply: groupsReply({ ids: ["thread:a", "thread:b"], confidence: 0.9 }),
    });
    return Effect.gen(function* () {
      const threadA = yield* createThread("dismiss:create:a", "thread:a");
      const threadB = yield* createThread("dismiss:create:b", "thread:b");
      yield* runPass("dismiss:pass:1");
      const suggestion = (yield* shellOf(threadA)).groupSuggestion;
      assert.isDefined(suggestion);
      assert.equal((yield* shellOf(threadB)).groupSuggestion?.id, suggestion?.id);

      const threads = yield* ThreadManagement.ThreadManagementService;
      const dismissed = yield* threads.dispatch({
        type: "thread.groupSuggestion.dismiss",
        commandId: CommandId.make("dismiss:answer"),
        threadId: threadA,
        suggestionId: suggestion?.id ?? "",
      });
      assert.notEqual(dismissed.storedEvents.length, 0);
      assert.equal((yield* shellOf(threadA)).groupSuggestion, null);
      assert.equal((yield* shellOf(threadB)).groupSuggestion, null);

      // The same call the effect worker makes when it takes the dismissal this answer queued.
      const service = yield* ThreadGroupSuggestionService.ThreadGroupSuggestionService;
      yield* service.recordDismissal({
        suggestionId: suggestion?.id ?? "",
        threadIds: suggestion?.threadIds ?? [],
        dismissedAt: DateTime.formatIso(yield* DateTime.now),
      });

      yield* runPass("dismiss:pass:2");
      assert.equal((yield* shellOf(threadA)).groupSuggestion, null);
      assert.equal((yield* shellOf(threadB)).groupSuggestion, null);
      assert.equal(harness.calls.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "accept groups exactly the members once, and a replayed command does nothing more",
    () => {
      const harness = makeHarness({
        settings: passSettings,
        reply: groupsReply({ ids: ["thread:a", "thread:b"], confidence: 0.9 }),
      });
      return Effect.gen(function* () {
        const threadA = yield* createThread("accept:create:a", "thread:a");
        const threadB = yield* createThread("accept:create:b", "thread:b");
        const threadC = yield* createThread("accept:create:c", "thread:c");
        yield* runPass("accept:pass");
        const suggestion = (yield* shellOf(threadA)).groupSuggestion;
        assert.isDefined(suggestion);

        const threads = yield* ThreadManagement.ThreadManagementService;
        const accept = (commandId: string) =>
          threads.dispatch({
            type: "thread.groupSuggestion.accept",
            commandId: CommandId.make(commandId),
            threadId: threadA,
            suggestionId: suggestion?.id ?? "",
          });

        const first = yield* accept("accept:answer");
        // One group write per member, and the same group for both: the acting row's own answer event is
        // the third, and it clears the proposal rather than naming a group.
        const grouped = first.storedEvents
          .filter((stored) => stored.event.type === "thread.tags-updated")
          .map((stored) => (stored.event.payload as { readonly group?: ThreadGroupLike }).group)
          .filter((group) => group != null);
        assert.equal(grouped.length, 2);
        assert.deepEqual(grouped[1], grouped[0]);

        const groupedA = yield* shellOf(threadA);
        const groupedB = yield* shellOf(threadB);
        assert.isNotNull(groupedA.group);
        assert.deepEqual(groupedB.group, groupedA.group);
        assert.equal(groupedA.groupSuggestion, null);
        assert.equal(groupedB.groupSuggestion, null);
        // The thread outside the proposal is untouched: no group, and never a proposal of its own.
        const untouched = yield* shellOf(threadC);
        assert.equal(untouched.group, undefined);
        assert.equal(untouched.groupSuggestion, undefined);

        const replay = yield* accept("accept:answer");
        assert.isTrue(replay.replayed === true);
        assert.deepEqual((yield* shellOf(threadA)).group, groupedA.group);
        assert.deepEqual((yield* shellOf(threadB)).group, groupedB.group);

        // A second answer under a fresh id changes nothing either: the rows no longer carry the proposal.
        const again = yield* accept("accept:answer:again");
        assert.equal(again.storedEvents.length, 0);
        assert.deepEqual((yield* shellOf(threadA)).group, groupedA.group);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("grouping a thread clears only a proposal it really carries", () => {
    const harness = makeHarness({ settings: passSettings });
    return Effect.gen(function* () {
      const threadA = yield* createThread("cleared:create:a", "thread:a");
      const threadB = yield* createThread("cleared:create:b", "thread:b");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const group = { id: "cleared-group", name: "Cleared" };

      // A row holding no proposal gains only the group: writing null over an absent field would be an
      // event for a change nobody can observe, and one more null an older client must tolerate.
      const plain = yield* threads.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("cleared:plain"),
        threadId: threadA,
        group,
        expectedGroup: null,
      });
      assert.equal(plain.storedEvents.length, 1);
      const plainEvent = plain.storedEvents[0]?.event;
      if (plainEvent?.type !== "thread.tags-updated") return;
      assert.isFalse("groupSuggestion" in plainEvent.payload);

      // A row carrying one loses it in the same write, because being grouped is what it asked for.
      const suggestion = proposalOf([threadA, threadB]);
      yield* threads.dispatch({
        type: "thread.groupSuggestion.set",
        commandId: CommandId.make("cleared:set:b"),
        threadId: threadB,
        suggestion,
      });
      const grouped = yield* threads.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("cleared:grouped"),
        threadId: threadB,
        group,
        expectedGroup: null,
      });
      assert.equal(grouped.storedEvents.length, 1);
      const groupedEvent = grouped.storedEvents[0]?.event;
      if (groupedEvent?.type !== "thread.tags-updated") return;
      assert.deepEqual(groupedEvent.payload.group, group);
      assert.equal(groupedEvent.payload.groupSuggestion, null);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("publishing a proposal emits a wire event and does not bump updatedAt", () => {
    const harness = makeHarness({ settings: passSettings });
    return Effect.gen(function* () {
      const threadA = yield* createThread("event:create:a", "thread:a");
      const threadB = yield* createThread("event:create:b", "thread:b");
      const before = yield* shellOf(threadA);
      const threads = yield* ThreadManagement.ThreadManagementService;

      const result = yield* threads.dispatch({
        type: "thread.groupSuggestion.set",
        commandId: CommandId.make("event:set:a"),
        threadId: threadA,
        suggestion: proposalOf([threadA, threadB]),
      });
      const stored = result.storedEvents[0];
      assert.isDefined(stored);
      // The event a client actually receives, not merely the row the projection holds.
      assert.equal(stored?.event.type, "thread.tags-updated");
      if (stored?.event.type !== "thread.tags-updated") return;
      assert.equal(stored.event.payload.groupSuggestion?.id, proposalOf([threadA, threadB]).id);
      const after = yield* shellOf(threadA);
      // A proposal is organisation, so the thread keeps its place in every thread list.
      assert.equal(
        DateTime.toEpochMillis(after.updatedAt),
        DateTime.toEpochMillis(before.updatedAt),
      );
      assert.equal(after.group, undefined);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("threadShellFromProjection carries a proposal and omits the key without one", () => {
    const harness = makeHarness({ settings: passSettings });
    return Effect.gen(function* () {
      const threadA = yield* createThread("builder:create:a", "thread:a");
      const threadB = yield* createThread("builder:create:b", "thread:b");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projection = () => threads.getThreadProjection(threadA).pipe(Effect.map((p) => p));
      const without = ProjectionStore.threadShellFromProjection(yield* projection());
      assert.isFalse("groupSuggestion" in without);

      yield* threads.dispatch({
        type: "thread.groupSuggestion.set",
        commandId: CommandId.make("builder:set:a"),
        threadId: threadA,
        suggestion: proposalOf([threadA, threadB]),
      });
      const withProposal = ProjectionStore.threadShellFromProjection(yield* projection());
      assert.equal(withProposal.groupSuggestion?.id, proposalOf([threadA, threadB]).id);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a shell snapshot read carries a proposal and omits the key without one", () => {
    const harness = makeHarness({ settings: passSettings });
    return Effect.gen(function* () {
      const threadA = yield* createThread("snapshot:create:a", "thread:a");
      const threadB = yield* createThread("snapshot:create:b", "thread:b");
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const find = (threadId: ThreadId) =>
        Effect.map(store.getShellSnapshot({ threadIds: [threadId] }), (snapshot) =>
          snapshot.threads.find((thread) => thread.id === threadId),
        );

      const without = yield* find(threadA);
      assert.isDefined(without);
      assert.isFalse("groupSuggestion" in (without ?? {}));

      yield* threads.dispatch({
        type: "thread.groupSuggestion.set",
        commandId: CommandId.make("snapshot:set:a"),
        threadId: threadA,
        suggestion: proposalOf([threadA, threadB]),
      });
      const withProposal = yield* find(threadA);
      assert.equal(withProposal?.groupSuggestion?.id, proposalOf([threadA, threadB]).id);
      // A thread the pass never touched still decodes, with the key absent rather than null.
      const untouched = yield* find(threadB);
      assert.isDefined(untouched);
      if (untouched === undefined) return;
      assert.isFalse("groupSuggestion" in untouched);
    }).pipe(Effect.provide(harness.layer));
  });
});
