import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN history_sequence INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN ended_sequence INTEGER`;
  yield* sql`ALTER TABLE workflow_waits ADD COLUMN opened_sequence INTEGER`;
  // Zero marks history whose order relative to other pre-migration events was never recorded.
  yield* sql`UPDATE workflow_steps SET ended_sequence = 0 WHERE ended_at IS NOT NULL`;
  yield* sql`UPDATE workflow_waits SET opened_sequence = 0 WHERE request_json IS NOT NULL`;
});
