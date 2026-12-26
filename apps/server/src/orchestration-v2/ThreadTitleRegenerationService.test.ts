import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as LiveThreadTitles from "./LiveThreadTitles.ts";
import { MAX_THREAD_TITLE_SUBJECT_CODE_POINTS } from "@t3tools/provider-core/server/textGenerationUtils";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { placeholderThreadTitle } from "./placeholderThreadTitle.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:title-regeneration");
const liveRenamingSettings = {
  liveThreadTitleRenamingEnabled: true,
  liveThreadTitleRenamingDebounceSeconds: 15,
} as const;
const seededClockMillis = Date.parse("2026-12-24T12:00:00.000Z");
const datePrefixSettings = { threadTitlePrefix: "mmdd" } as const;

/** The `MMDD` the host's own calendar turns the seeded instant into, in any timezone. */
function localDatePrefix(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(DateTime.toDate(DateTime.makeUnsafe(seededClockMillis)));
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return `${month}${day}`;
}

function stampedTitle(subject: string): string {
  return `${localDatePrefix()} | ${subject}`;
}
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in title regeneration tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness(
  options: {
    readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
    readonly settings?: ProviderReplayHarness.ProviderReplayLayerOptions["settings"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-title-regeneration" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { generateThreadTitle },
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerProject,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      layerDatabase,
    ),
    generateThreadTitle,
  };
}

function createThread(input: {
  readonly command: string;
  readonly thread: string;
  readonly worktreePath?: string;
  readonly title?: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(input.command),
      threadId,
      projectId,
      title: input.title ?? "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function dispatchUserMessage(input: {
  readonly command: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(input.command),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.command}:message`),
      text: input.text,
      attachments: input.attachments ?? [],
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

/** Records a settled source run with one exchange, as a provider turn would. */
function recordRun(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant?: string;
  readonly status?: "completed" | "rolled_back" | "running";
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const message = (role: "user" | "assistant", text: string) =>
      messageUpdatedEvent(
        `${input.runId}:${role}`,
        makeMessage(input.threadId, MessageId.make(`${input.runId}:${role}`), now, {
          runId: input.runId,
          role,
          text,
          createdBy: "user",
          creationSource: "web",
        }),
      );
    yield* eventSink.write({
      events: [
        runEvent(
          `${input.runId}:created`,
          "run.created",
          makeRun(input.threadId, input.runId, now, {
            ordinal: input.ordinal,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`${input.runId}:user`),
            status: input.status ?? "completed",
            ...(input.status === "running" ? {} : { completedAt: now }),
          }),
        ),
        providerThreadUpdatedEvent(
          `${input.runId}:provider-thread`,
          makeProviderThread(input.threadId, providerThreadId, now, {
            driver: adapter.driver,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            lastRunOrdinal: input.ordinal,
          }),
        ),
        message("user", input.user),
        ...(input.assistant === undefined ? [] : [message("assistant", input.assistant)]),
      ],
    });
  });
}

/** Settles one assistant reply on a run mid-flight, which is what a live rename waits for. */
function settleAssistantMessage(input: {
  readonly event: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly at?: DateTime.Utc;
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = input.at ?? (yield* DateTime.now);
    const stored = yield* eventSink.write({
      events: [
        messageUpdatedEvent(
          input.event,
          makeMessage(input.threadId, input.messageId, now, {
            runId: input.runId,
            text: input.text,
          }),
        ),
      ],
    });
    const sequence = stored[0]?.sequence;
    if (sequence === undefined)
      return yield* Effect.die(new Error(`Message ${input.event} was not stored.`));
    return sequence;
  });
}

/** Ends a run with the reply that ended it, as a finishing provider turn writes the two together. */
function endRun(input: {
  readonly event: string;
  readonly run: OrchestrationV2Run;
  readonly reply?: string;
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const stored = yield* eventSink.write({
      events: [
        runEvent(
          input.event,
          "run.updated",
          { ...input.run, status: "completed", completedAt: now },
          now,
        ),
        ...(input.reply === undefined
          ? []
          : [
              messageUpdatedEvent(
                `${input.event}:reply`,
                makeMessage(input.run.threadId, MessageId.make(`${input.event}:reply`), now, {
                  runId: input.run.id,
                  text: input.reply,
                }),
              ),
            ]),
      ],
    });
    const sequence = stored[0]?.sequence;
    if (sequence === undefined)
      return yield* Effect.die(new Error(`Run end ${input.event} was not stored.`));
    return sequence;
  });
}

/**
 * A live rename arms on its own fiber, so wait for the marker it writes instead of reading the
 * projection at a moment that fiber may not have reached.
 */
function awaitLiveTitleRenaming(threadId: ThreadId, afterSequence: number) {
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const waiting = yield* orchestrator
      .streamStoredEventsFrom({
        threadId,
        afterSequence,
        eventType: "thread.metadata-updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "thread.metadata-updated" &&
            stored.event.payload.titleRegeneration != null,
        ),
        Stream.runHead,
        Effect.map((head) => {
          const stored = Option.getOrUndefined(head);
          return stored?.event.type === "thread.metadata-updated"
            ? stored.event.payload.titleRegeneration
            : undefined;
        }),
        // A window that has closed without arming is the answer: nothing further will arm it.
        Effect.timeoutOption("18 seconds"),
        Effect.map(Option.getOrUndefined),
        Effect.forkChild,
      );
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    yield* TestClock.adjust("20 seconds");
    return yield* Fiber.join(waiting);
  });
}

function armRegeneration(input: { readonly command: string; readonly threadId: ThreadId }) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const requestId = CommandId.make(input.command);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId: input.threadId,
      regenerateTitle: true,
    });
    return requestId;
  });
}

/** Forks a source thread at its middle run, between a rolled-back run and later work. */
function forkSeededSource(prefix: string, sideChat = false, rollbackPriorRun = true) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sourceThreadId = yield* createThread({
      command: `${prefix}:create`,
      thread: `${prefix}:source`,
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:0`),
      ordinal: 1,
      user: "Rolled back attempt",
      assistant: "Discarded.",
      status: rollbackPriorRun ? "rolled_back" : "completed",
    });
    yield* TestClock.adjust(1);
    const forkRunId = RunId.make(`${prefix}:run:1`);
    yield* recordRun({
      threadId: sourceThreadId,
      runId: forkRunId,
      ordinal: 2,
      user: "Move session storage from Redis to Postgres",
      assistant: "Sessions now persist in the Postgres sessions table.",
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:2`),
      ordinal: 3,
      user: "Later work the fork never saw",
      assistant: "Done.",
    });
    const forkThreadId = ThreadId.make(`${prefix}:target`);
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`${prefix}:fork`),
      sourceThreadId,
      targetThreadId: forkThreadId,
      sourcePoint: { type: "run", runId: forkRunId },
      sideChat,
      createdBy: "user",
      creationSource: "web",
    });
    return { sourceThreadId, forkRunId, forkThreadId };
  });
}

describe("ThreadTitleRegenerationService", () => {
  it.effect("keeps a title set before the first message unless it is a placeholder", () =>
    Effect.gen(function* () {
      const seed = "work on this and pr to dev";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // An MCP launch names the thread, or leaves a placeholder, and sends no message.
        for (const [key, title, titleRenamed, compactFirst, expectedTitle, generates] of [
          [
            "preset",
            "[API] #4821 - retry webhook deliveries after a timeout",
            false,
            false,
            undefined,
            false,
          ],
          ["placeholder", placeholderThreadTitle("Parent", 0), false, false, seed, true],
          ["named like a placeholder", "Release thread 2", true, false, undefined, false],
          ["named, then compacted", "Release notes", true, true, undefined, false],
          ["draft titled by its /compact", "/compact", false, true, seed, true],
          ["launch named /compact", "/compact", true, true, undefined, false],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:${key}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`command:title:${key}:create`),
            threadId,
            projectId,
            title,
            ...(titleRenamed ? { titleRenamed } : {}),
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          if (compactFirst) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:title:${key}:compact`),
              threadId,
              messageId: MessageId.make(`command:title:${key}:compact:message`),
              text: "/compact",
              titleSeed: "/compact",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const requestId = CommandId.make(`command:title:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle ?? title, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("arms and clears the regeneration marker through metadata commands", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* createThread({
          command: "command:title:arm:create",
          thread: "thread:title:arm",
        });

        const firstRequest = yield* armRegeneration({ command: "command:title:arm:1", threadId });
        const armed = yield* threads.getThreadProjection(threadId);
        assert.equal(armed.thread.titleRegeneration?.requestId, firstRequest);
        assert.deepEqual(
          (yield* outbox.listByCommandId(firstRequest)).map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
        );

        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:abandon"),
          threadId,
          regenerateTitle: false,
        });
        const abandoned = yield* threads.getThreadProjection(threadId);
        assert.isNotOk(abandoned.thread.titleRegeneration);

        yield* armRegeneration({ command: "command:title:arm:2", threadId });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:rename"),
          threadId,
          title: "Manual title",
        });
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Manual title");
        assert.isNotOk(renamed.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("lands the regenerated title from the conversation digest", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Fresh title" }),
      });
      const fs = yield* FileSystem.FileSystem;
      const existingWorktree = yield* fs.makeTempDirectoryScoped({ prefix: "title-worktree-" });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const cases = [
          { name: "removed", worktreePath: "/repo-worktrees/removed-by-cleanup", cwd: "/repo" },
          { name: "existing", worktreePath: existingWorktree, cwd: existingWorktree },
        ];
        for (const [index, testCase] of cases.entries()) {
          const threadId = yield* createThread({
            command: `command:title:landing:${testCase.name}:create`,
            thread: `thread:title:landing:${testCase.name}`,
            worktreePath: testCase.worktreePath,
          });
          yield* dispatchUserMessage({
            command: `command:title:landing:${testCase.name}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:landing:${testCase.name}:1`,
            threadId,
          });

          yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const call = harness.generateThreadTitle.mock.calls[index]?.[0];
          assert.equal(call?.previousTitle, "Seed title");
          assert.equal(call?.cwd, testCase.cwd);
          assert.include(call?.message, "USER:\nInvestigate the flaky login test");
          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, "Fresh title");
          assert.isNotOk(projection.thread.titleRegeneration);
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ name: "its first message", followUp: true }])(
    "titles a fork with $name from the source history up to the fork point",
    ({ followUp }) =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const { forkThreadId } = yield* forkSeededSource("thread:title:fork");
          const requestId = CommandId.make("command:title:fork:request");
          const messageId = MessageId.make("command:title:fork:request:message");
          if (followUp) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: requestId,
              threadId: forkThreadId,
              messageId,
              text: "Try SQLite instead",
              titleSeed: "Try SQLite instead",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          } else {
            yield* armRegeneration({ command: requestId, threadId: forkThreadId });
          }

          yield* titleRegeneration.execute({
            threadId: forkThreadId,
            requestId,
            kind: followUp ? { type: "initial", messageId } : { type: "regenerate" },
          });

          const call = harness.generateThreadTitle.mock.calls[0]?.[0];
          assert.equal(call?.message, followUp ? "Try SQLite instead" : "");
          assert.equal(call?.forkSource?.title, "Seed title");
          assert.include(call?.forkSource?.history, "Move session storage from Redis to Postgres");
          assert.include(call?.forkSource?.history, "Sessions now persist in the Postgres");
          assert.notInclude(call?.forkSource?.history, "Later work the fork never saw");
          assert.notInclude(call?.forkSource?.history, "Rolled back attempt");
          const fork = yield* threads.getThreadRecords(forkThreadId, []);
          assert.equal(fork.thread.title, "Generated title");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears the marker and keeps the title when generation fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail:
                "Codex CLI command failed: OpenAI Codex\nuser\nConversation text\nmodel unavailable\n",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:failure:create",
          thread: "thread:title:failure",
        });
        yield* dispatchUserMessage({
          command: "command:title:failure:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:failure:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "model unavailable (codex / gpt-6-luna)",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the model behind a failure when the reason has to be clipped", () =>
    Effect.gen(function* () {
      // The suffix is the actionable part, so it survives truncation of a long provider detail.
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: `provider said: ${"x".repeat(400)}`,
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:clip:create",
          thread: "thread:title:clip",
        });
        yield* dispatchUserMessage({
          command: "command:title:clip:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:clip:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        const message = projection.thread.lastTitleRegeneration?.message ?? "";
        assert.isTrue(message.endsWith(" (codex / gpt-6-luna)"), message.slice(-40));
        assert.equal(message.length, 300);
        assert.equal(projection.thread.lastTitleRegeneration?.requestId === requestId, true);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the title when the title model declines", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Title withheld", declined: true }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:declined:create",
          thread: "thread:title:declined",
        });
        yield* dispatchUserMessage({
          command: "command:title:declined:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:declined:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          { title: thread.title, status: thread.lastTitleRegeneration?.status },
          { title: "Seed title", status: "failed" },
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("retries an initial title after a transient failure", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Codex CLI request timed out.",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:timeout:create",
          thread: "thread:title:timeout",
        });
        yield* dispatchUserMessage({
          command: "command:title:timeout:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:timeout", threadId });
        const messageId = MessageId.make("command:title:timeout:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);

        assert.equal(harness.generateThreadTitle.mock.calls.length, 3);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stops retrying an initial title the provider refused with a status", () =>
    Effect.gen(function* () {
      // Agent-backed runners reduce a provider error to its HTTP status, so a quota refusal arrives
      // as "returned HTTP 429" and must not spend the whole initial-title window on retries.
      const cases = [
        { detail: "Pi could not generate text: the model provider returned HTTP 429.", calls: 1 },
        { detail: "Pi could not generate text: the model provider returned HTTP 401.", calls: 1 },
        { detail: "Pi could not generate text: the model provider returned HTTP 403.", calls: 1 },
        { detail: "Pi could not generate text: the model provider reported an error.", calls: 3 },
      ];
      for (const [index, { detail, calls }] of cases.entries()) {
        const harness = makeHarness({
          generateTitle: () =>
            Effect.fail(new TextGenerationError({ operation: "generateThreadTitle", detail })),
        });
        const prefix = `command:title:refusal:${index}`;
        yield* Effect.gen(function* () {
          const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const threadId = yield* createThread({
            command: `${prefix}:create`,
            thread: `thread:title:refusal:${index}`,
          });
          yield* dispatchUserMessage({
            command: `${prefix}:message`,
            threadId,
            text: "Fix the flaky login test",
          });
          const requestId = yield* armRegeneration({ command: prefix, threadId });
          const messageId = MessageId.make(`${prefix}:message:message`);

          const fiber = yield* Effect.forkChild(
            service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
          );
          yield* TestClock.adjust("1 minute");
          yield* Fiber.join(fiber);
        }).pipe(Effect.provide(harness.layer));

        assert.equal(harness.generateThreadTitle.mock.calls.length, calls, detail);
      }
    }),
  );

  it.effect("clears the initial title marker within a minute when the provider hangs", () =>
    Effect.gen(function* () {
      // Text generation runners give up on their own only after 180 seconds.
      const harness = makeHarness({
        generateTitle: () =>
          Effect.sleep("180 seconds").pipe(
            Effect.andThen(
              Effect.fail(
                new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: "Codex CLI request timed out.",
                }),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:hang:create",
          thread: "thread:title:hang",
        });
        yield* dispatchUserMessage({
          command: "command:title:hang:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:hang", threadId });
        const messageId = MessageId.make("command:title:hang:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        const projection = yield* threads.getThreadProjection(threadId);
        yield* Fiber.interrupt(fiber);

        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stamps the creation date on a regenerated subject", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: "1224 | Drifted title" }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:prefix:create",
          thread: "thread:title:prefix",
        });
        yield* dispatchUserMessage({
          command: "command:title:prefix:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:prefix:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, stampedTitle("Drifted title"));
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "renamed",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("measures an echoed date out of the subject's length", () =>
    Effect.gen(function* () {
      const subject = "r".repeat(MAX_THREAD_TITLE_SUBJECT_CODE_POINTS);
      const answers = [`1224 | ${subject}`, subject];
      let answer = 0;
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: answers[answer++] ?? subject }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        for (const key of ["echoed", "bare"] as const) {
          const threadId = yield* createThread({
            command: `command:title:prefix-budget:${key}:create`,
            thread: `thread:title:prefix-budget:${key}`,
          });
          yield* dispatchUserMessage({
            command: `command:title:prefix-budget:${key}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:prefix-budget:${key}:1`,
            threadId,
          });

          yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, stampedTitle(subject), key);
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stamps once a reply that already opens with its own date", () =>
    Effect.gen(function* () {
      let echoed = "";
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: echoed }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        for (const separator of [" | ", " - ", ": ", " "]) {
          const key = separator.trim() === "" ? "space" : separator.trim();
          const threadId = yield* createThread({
            command: `command:title:prefix-echo:${key}:create`,
            thread: `thread:title:prefix-echo:${key}`,
          });
          yield* dispatchUserMessage({
            command: `command:title:prefix-echo:${key}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:prefix-echo:${key}:1`,
            threadId,
          });
          echoed = `${localDatePrefix()}${separator}Drifted title`;

          yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, stampedTitle("Drifted title"), separator);
          assert.equal(projection.thread.title.split(localDatePrefix()).length - 1, 1, separator);
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the title when the reply is nothing but the stamp", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: localDatePrefix() }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:prefix-only:create",
          thread: "thread:title:prefix-only",
        });
        yield* dispatchUserMessage({
          command: "command:title:prefix-only:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:prefix-only:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "unchanged",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stamps the creation date on an initial subject", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: "Fix login redirect" }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        // Only a placeholder title lets the first message ask for a subject, as on a fresh thread.
        const threadId = yield* createThread({
          command: "command:title:prefix-initial:create",
          thread: "thread:title:prefix-initial",
          title: placeholderThreadTitle("Project", 0),
        });
        const requestId = CommandId.make("command:title:prefix-initial:message");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: requestId,
          threadId,
          messageId: MessageId.make(`${requestId}:message`),
          text: "Fix login redirect after the token refresh",
          titleSeed: "Fix login redirect after the token refresh",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });

        yield* service.execute({
          threadId,
          requestId,
          kind: { type: "initial", messageId: MessageId.make(`${requestId}:message`) },
        });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, stampedTitle("Fix login redirect"));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the title when only the stamped prefix would change", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: "Generated title" }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:prefix-same:create",
          thread: "thread:title:prefix-same",
          title: stampedTitle("Generated title"),
        });
        yield* dispatchUserMessage({
          command: "command:title:prefix-same:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:prefix-same:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, stampedTitle("Generated title"));
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "unchanged",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("leaves titles alone while the prefix setting stays none", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "0107 | Untouched subject" }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:prefix-none:create",
          thread: "thread:title:prefix-none",
        });
        yield* dispatchUserMessage({
          command: "command:title:prefix-none:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:prefix-none:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "0107 | Untouched subject");
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "renamed",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps a long subject while the prefix setting stays none", () =>
    Effect.gen(function* () {
      const long = "r".repeat(MAX_THREAD_TITLE_SUBJECT_CODE_POINTS + 10);
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: long }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:prefix-none-long:create",
          thread: "thread:title:prefix-none-long",
        });
        yield* dispatchUserMessage({
          command: "command:title:prefix-none-long:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:prefix-none-long:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, long);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "renamed",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refuses that same long subject once the prefix setting is mmdd", () =>
    Effect.gen(function* () {
      const long = "r".repeat(MAX_THREAD_TITLE_SUBJECT_CODE_POINTS + 10);
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () => Effect.succeed({ title: long }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:mmdd-long:create",
          thread: "thread:title:mmdd-long",
        });
        yield* dispatchUserMessage({
          command: "command:title:mmdd-long:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:mmdd-long:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: `The model returned a title longer than ${MAX_THREAD_TITLE_SUBJECT_CODE_POINTS} characters.`,
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the title when the model returns prose instead of a subject", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: datePrefixSettings,
        generateTitle: () =>
          Effect.succeed({ title: "Fix login\nIt breaks after the token refresh" }),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(seededClockMillis);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:prefix-reject:create",
          thread: "thread:title:prefix-reject",
        });
        yield* dispatchUserMessage({
          command: "command:title:prefix-reject:message",
          threadId,
          text: "Investigate the flaky login test",
        });
        const requestId = yield* armRegeneration({
          command: "command:title:prefix-reject:1",
          threadId,
        });

        yield* service.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "The model returned more than one line.",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("gives up on a hung regeneration within a minute", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.sleep("180 seconds").pipe(
            Effect.andThen(
              Effect.fail(
                new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: "Codex CLI request timed out.",
                }),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:regen-hang:create",
          thread: "thread:title:regen-hang",
        });
        yield* dispatchUserMessage({
          command: "command:title:regen-hang:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:regen-hang", threadId });

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "regenerate" } }),
        );
        yield* TestClock.adjust("59 seconds");
        const armed = yield* threads.getThreadProjection(threadId);
        assert.isOk(armed.thread.titleRegeneration);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(fiber);

        const projection = yield* threads.getThreadProjection(threadId);
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.equal(projection.thread.title, "Seed title");
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "Timed out after 60 seconds. (codex / gpt-6-luna)",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("regenerates a running thread's title once its output goes quiet", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: liveRenamingSettings,
        generateTitle: () => Effect.succeed({ title: "Drifted title" }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:live:create",
          thread: "thread:title:live",
        });
        const runId = RunId.make("run:title:live");
        yield* recordRun({
          threadId,
          runId,
          ordinal: 1,
          user: "Investigate the flaky login test",
          status: "running",
        });
        const settled = yield* settleAssistantMessage({
          event: "title:live:output",
          threadId,
          runId,
          messageId: MessageId.make("message:title:live:1"),
          text: "The flakiness is the session store, not the login form.",
        });

        const armed = yield* awaitLiveTitleRenaming(threadId, settled);
        if (armed == null) return yield* Effect.die(new Error("No live rename armed."));
        // The rename names the reply it followed, so one lull cannot arm two of them.
        assert.equal(
          armed.requestId,
          CommandId.make(`command:live-thread-title:${threadId}:${settled}`),
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(armed.requestId)).map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
        );

        yield* service.execute({
          threadId,
          requestId: armed.requestId,
          kind: { type: "regenerate" },
        });
        const call = harness.generateThreadTitle.mock.calls[0]?.[0];
        assert.equal(call?.previousTitle, "Seed title");
        assert.include(call?.message, "The flakiness is the session store");
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Drifted title");
        assert.isNotOk(renamed.thread.titleRenamed);
        assert.isNotOk(renamed.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("restarts the window on newer output instead of renaming on a timer", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ settings: liveRenamingSettings });
      yield* Effect.gen(function* () {
        const threadId = yield* createThread({
          command: "command:title:live-debounce:create",
          thread: "thread:title:live-debounce",
        });
        const runId = RunId.make("run:title:live-debounce");
        yield* recordRun({
          threadId,
          runId,
          ordinal: 1,
          user: "Investigate the flaky login test",
          status: "running",
        });
        const first = yield* settleAssistantMessage({
          event: "title:live-debounce:output:first",
          threadId,
          runId,
          messageId: MessageId.make("message:title:live-debounce:1"),
          text: "Reading the failing test.",
        });
        // Still inside the first window, so this reply replaces it instead of queueing another.
        yield* TestClock.adjust("12 seconds");
        const second = yield* settleAssistantMessage({
          event: "title:live-debounce:output:second",
          threadId,
          runId,
          messageId: MessageId.make("message:title:live-debounce:2"),
          text: "Reading the session store too.",
        });

        const armed = yield* awaitLiveTitleRenaming(threadId, first);
        if (armed == null) return yield* Effect.die(new Error("No live rename armed."));
        assert.equal(
          armed.requestId,
          CommandId.make(`command:live-thread-title:${threadId}:${second}`),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("regenerates nothing while the setting stays off", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThread({
          command: "command:title:live-off:create",
          thread: "thread:title:live-off",
        });
        const runId = RunId.make("run:title:live-off");
        yield* recordRun({
          threadId,
          runId,
          ordinal: 1,
          user: "Investigate the flaky login test",
          status: "running",
        });
        yield* settleAssistantMessage({
          event: "title:live-off:output",
          threadId,
          runId,
          messageId: MessageId.make("message:title:live-off:1"),
          text: "The flakiness is the session store.",
        });
        yield* TestClock.adjust("10 minutes");

        const { thread } = yield* threads.getThreadRecords(threadId, []);
        assert.isNotOk(thread.titleRegeneration);
        assert.equal(harness.generateThreadTitle.mock.calls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("renames the thread a run ended while drifting away from", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        settings: liveRenamingSettings,
        generateTitle: () => Effect.succeed({ title: "Postgres sessions" }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:live-end:create",
          thread: "thread:title:live-end",
        });
        const runId = RunId.make("run:title:live-end");
        yield* recordRun({
          threadId,
          runId,
          ordinal: 1,
          user: "Investigate the flaky login test",
          status: "running",
        });
        const run = (yield* threads.getThreadRecords(threadId, ["runs"])).runs.find(
          (candidate) => candidate.id === runId,
        );
        if (run === undefined) return yield* Effect.die(new Error("Live run missing."));
        // A turn's last reply and its completion land together, so only the completion is left to ask.
        const ended = yield* endRun({
          event: "title:live-end:completed",
          run,
          reply: "Sessions now persist in the Postgres table.",
        });

        const armed = yield* awaitLiveTitleRenaming(threadId, ended);
        if (armed == null) return yield* Effect.die(new Error("Run end armed no rename."));
        assert.equal(
          armed.requestId,
          CommandId.make(`command:live-thread-title:${threadId}:${ended}`),
        );

        yield* service.execute({
          threadId,
          requestId: armed.requestId,
          kind: { type: "regenerate" },
        });
        const call = harness.generateThreadTitle.mock.calls[0]?.[0];
        assert.include(call?.message, "Sessions now persist in the Postgres table");
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Postgres sessions");

        // The completion is not asked twice, however often its run is reported again.
        const again = yield* endRun({ event: "title:live-end:completed:again", run });
        assert.isUndefined(yield* awaitLiveTitleRenaming(threadId, again));
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        assert.isNotOk(thread.titleRegeneration);
        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps a live rename away from threads and output it must not touch", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ settings: liveRenamingSettings });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThread({
          command: "command:title:live-guard:create",
          thread: "thread:title:live-guard",
        });
        const runId = RunId.make("run:title:live-guard");
        yield* recordRun({
          threadId,
          runId,
          ordinal: 1,
          user: "Investigate the flaky login test",
          status: "running",
        });
        const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const run = runs.find((candidate) => candidate.id === runId);
        if (run === undefined) return yield* Effect.die(new Error("Guard run missing."));
        const outputAtMs = 20_000;
        const due = (
          trigger: "output" | "run_end",
          overrides: Partial<typeof thread> = {},
          candidate: OrchestrationV2Run | undefined = run,
        ) =>
          LiveThreadTitles.liveThreadTitleRenamingDue({
            enabled: true,
            thread: { ...thread, ...overrides },
            run: candidate,
            trigger,
            outputAtMs,
          });
        const requestId = CommandId.make("command:title:live-guard:prior");
        // The leaf keeps its own copy so the orchestrator can ask it without importing the service.
        assert.sameMembers(
          [...LiveThreadTitles.WORKING_RUN_STATUSES],
          [...ThreadManagement.ACTIVE_RUN_STATUSES],
        );

        assert.isTrue(due("output"));
        assert.isTrue(due("run_end", {}, { ...run, status: "completed" }));
        assert.isFalse(
          LiveThreadTitles.liveThreadTitleRenamingDue({
            enabled: false,
            thread,
            run,
            trigger: "output",
            outputAtMs,
          }),
        );
        // A title the user typed stays theirs, however far the run drifts from it.
        assert.isFalse(due("output", { titleRenamed: true }));
        // One rename runs at a time.
        assert.isFalse(
          due("output", { titleRegeneration: { requestId, startedAt: DateTime.makeUnsafe(0) } }),
        );
        // A reply the last rename already read is not newer for being written down again.
        assert.isFalse(
          due("output", {
            lastTitleRegeneration: {
              status: "renamed",
              requestId,
              completedAt: DateTime.makeUnsafe(outputAtMs),
            },
          }),
        );
        // A run that stopped working is titled by its completion, not by a late reply update.
        assert.isFalse(due("output", {}, { ...run, status: "completed" }));
        assert.isFalse(due("run_end", {}, { ...run, status: "rolled_back" }));
        // A session that died mid-run settles the run failed, so nothing asks to rename it.
        assert.isFalse(due("run_end", {}, { ...run, status: "failed" }));
        assert.isFalse(due("run_end", {}, { ...run, status: "interrupted" }));
        assert.isFalse(
          LiveThreadTitles.liveThreadTitleRenamingDue({
            enabled: true,
            thread,
            run: undefined,
            trigger: "output",
            outputAtMs,
          }),
        );
        // Work no thread list shows has no title worth a model call.
        assert.isFalse(
          due("output", { lineage: { ...thread.lineage, relationshipToParent: "subagent" } }),
        );
        assert.isFalse(due("output", { lineage: { ...thread.lineage, sideChat: true } }));
        assert.isFalse(due("output", { lineage: { ...thread.lineage, workflowStep: true } }));
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
