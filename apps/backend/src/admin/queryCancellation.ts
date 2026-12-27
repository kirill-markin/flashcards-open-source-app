import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { HttpError } from "../shared/errors";
import { withReportingCancellationClient } from "./reportingDb";

// In the local server a report can be waiting for either a pool slot or a retry, with no PID yet.
const localQueries = new Map<string, AbortController>();

export function adminQueryTag(subjectUserId: string, queryId: string): string {
  const digest = createHash("sha256").update(JSON.stringify([subjectUserId, queryId])).digest("base64url");
  return `admin-report:${digest}`;
}

export async function prepareAdminQueryPrefix(client: pg.PoolClient, tag: string | undefined): Promise<string> {
  if (tag === undefined) return "";
  await client.query("SELECT set_config('application_name', $1, true)", [tag]);
  return "/* admin-report */ ";
}

function cancelledQueryError(): HttpError {
  return new HttpError(409, "Admin report query cancelled.", "ADMIN_QUERY_CANCELLED");
}

export async function withAdminQueryCancellation<Result>(
  tag: string | undefined,
  run: (signal: AbortSignal | undefined) => Promise<Result>,
): Promise<Result> {
  if (tag === undefined) return run(undefined);
  if (localQueries.has(tag)) {
    throw new HttpError(409, "Admin query ID is already in use.", "ADMIN_QUERY_DUPLICATE_ID");
  }
  const controller = new AbortController();
  localQueries.set(tag, controller);
  try {
    return await run(controller.signal);
  } catch (error) {
    // Statement timeouts also use 57014 and must still surface as failures.
    if (error instanceof pg.DatabaseError && error.code === "57014"
      && error.message === "canceling statement due to user request") {
      throw cancelledQueryError();
    }
    throw error;
  } finally {
    localQueries.delete(tag);
  }
}

export async function cancelAdminQueries(tags: ReadonlyArray<string>): Promise<void> {
  const signalled = new Set<string>();
  for (const tag of tags) {
    const localQuery = localQueries.get(tag);
    if (localQuery !== undefined) {
      localQuery.abort(cancelledQueryError());
      signalled.add(tag);
    }
  }

  await withReportingCancellationClient(async (client) => {
    // Each probe uses a fresh activity snapshot. A cancel can beat another Lambda to startup,
    // or reach it between statements. The reporting transaction always destroys its connection.
    for (const delayMs of [0, 60, 200, 400]) {
      if (delayMs > 0) await wait(delayMs);
      const result = await client.query<{ application_name: string; cancelled: boolean }>(
        `SELECT application_name, pg_cancel_backend(pid) AS cancelled
         FROM pg_catalog.pg_stat_activity
         WHERE datname = current_database() AND usename = current_user
           AND backend_type = 'client backend' AND pid <> pg_backend_pid()
           AND application_name = ANY($1::text[]) AND state = 'active'
           AND starts_with(query, '/* admin-report */')`,
        [tags],
      );
      for (const row of result.rows) {
        if (row.cancelled) signalled.add(row.application_name);
      }
      // A signal sent just as a statement finished may have missed the next statement.
      if (delayMs > 0 && result.rows.length === 0 && tags.every((tag) => signalled.has(tag))) return;
    }
  });
}
