import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Refused grouping proposals, named by an id derived from their thread ids so the pass stays off them.
 * `thread_ids_json` records what was refused; rows past the store's retention are pruned as writes land.
 */
export default Effect.gen(function* () {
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
});
