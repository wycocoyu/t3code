import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadGroupSuggestionId } from "@t3tools/contracts/threadGroupSuggestions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  type ThreadGroupSuggestionDismissalRepositoryError,
  toPersistenceSqlError,
} from "./Errors.ts";

/** How long a refused proposal stays refused. Past this a person may well want it again. */
export const DISMISSAL_RETENTION_DAYS = 30;

/**
 * Most refusals one pass consults. A person who refuses everything eventually stops seeing
 * proposals anyway, and this keeps the read a bounded index scan rather than a table walk.
 */
const MAX_DISMISSED_IDS = 500;

export const ThreadGroupSuggestionDismissal = Schema.Struct({
  suggestionId: ThreadGroupSuggestionId,
  threadIds: Schema.Array(ThreadId),
  dismissedAt: IsoDateTime,
});
export type ThreadGroupSuggestionDismissal = typeof ThreadGroupSuggestionDismissal.Type;

export class ThreadGroupSuggestionDismissalRepository extends Context.Service<
  ThreadGroupSuggestionDismissalRepository,
  {
    readonly record: (
      dismissal: ThreadGroupSuggestionDismissal,
    ) => Effect.Effect<void, ThreadGroupSuggestionDismissalRepositoryError>;
    /** Ids of proposals refused within the retention, newest first. */
    readonly dismissedIds: () => Effect.Effect<
      ReadonlyArray<ThreadGroupSuggestionId>,
      ThreadGroupSuggestionDismissalRepositoryError
    >;
  }
>()("t3/persistence/ThreadGroupSuggestionDismissals/ThreadGroupSuggestionDismissalRepository") {}

const encodeThreadIds = (threadIds: ReadonlyArray<string>) =>
  JSON.stringify(threadIds.map(String).toSorted());

/** Shared by `record` and `dismissedIds` so a row cannot be read after it has expired. */
const retentionCutoff = Effect.map(DateTime.now, (now) =>
  DateTime.formatIso(DateTime.subtract(now, { days: DISMISSAL_RETENTION_DAYS })),
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_group_suggestion_dismissals (
      suggestion_id TEXT PRIMARY KEY,
      thread_ids_json TEXT NOT NULL,
      dismissed_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_group_suggestion_dismissals_time_idx
    ON thread_group_suggestion_dismissals(dismissed_at)
  `;

  const recordRow = SqlSchema.void({
    Request: ThreadGroupSuggestionDismissal,
    execute: (dismissal) =>
      sql`
        INSERT INTO thread_group_suggestion_dismissals (
          suggestion_id,
          thread_ids_json,
          dismissed_at
        )
        VALUES (
          ${dismissal.suggestionId},
          ${encodeThreadIds(dismissal.threadIds)},
          ${dismissal.dismissedAt}
        )
        ON CONFLICT (suggestion_id) DO UPDATE SET
          thread_ids_json = excluded.thread_ids_json,
          dismissed_at = excluded.dismissed_at
      `,
  });

  const prune = Effect.fn("ThreadGroupSuggestionDismissals.prune")(function* (cutoff: string) {
    yield* sql`
      DELETE FROM thread_group_suggestion_dismissals WHERE dismissed_at < ${cutoff}
    `;
  });

  const record: ThreadGroupSuggestionDismissalRepository["Service"]["record"] = Effect.fn(
    "ThreadGroupSuggestionDismissalRepository.record",
  )(
    function* (dismissal) {
      const cutoff = yield* retentionCutoff;
      yield* recordRow(dismissal);
      yield* prune(cutoff);
    },
    (effect) =>
      effect.pipe(
        Effect.mapError(toPersistenceSqlError("ThreadGroupSuggestionDismissalRepository.record")),
      ),
  );

  const listDismissedIds: ThreadGroupSuggestionDismissalRepository["Service"]["dismissedIds"] =
    () =>
      retentionCutoff.pipe(
        Effect.flatMap((cutoff) =>
          sql<{ readonly suggestion_id: string }>`
          SELECT suggestion_id
          FROM thread_group_suggestion_dismissals
          WHERE dismissed_at >= ${cutoff}
          ORDER BY dismissed_at DESC
          LIMIT ${MAX_DISMISSED_IDS}
        `.pipe(NodeSqliteClient.readOnly),
        ),
        Effect.map((rows) => rows.map((row) => row.suggestion_id)),
        Effect.mapError(
          toPersistenceSqlError("ThreadGroupSuggestionDismissalRepository.dismissedIds"),
        ),
      );

  return ThreadGroupSuggestionDismissalRepository.of({
    record,
    dismissedIds: listDismissedIds,
  });
});

export const layer = Layer.effect(ThreadGroupSuggestionDismissalRepository, make);
