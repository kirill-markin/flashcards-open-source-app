import { randomUUID } from "node:crypto";
import pg from "pg";
import { getDatabaseUrl } from "../database/config";
import { runDatabaseOperationsWithDeadline, type DatabaseExecutor } from "../database/core";
import { standaloneScheduledJobScope } from "./scheduledJobScope";
import { runCommunityLeaderboardSnapshot } from "../entrypoints/scheduledJobs/communityLeaderboardSnapshot";
import { runCountryRetention } from "../entrypoints/scheduledJobs/countryRetention";
import { runDailyVisitorHashSaltExpiry } from "../entrypoints/scheduledJobs/dailyVisitorHashSaltExpiry";
import { runGeneratedMediaPromotion } from "../entrypoints/scheduledJobs/generatedMediaPromotion";
import type { ScheduledJobInvocation } from "../entrypoints/scheduledJobs/invocation";
import { runMultipartCompletionReconciliation } from "../entrypoints/scheduledJobs/multipartCompletionReconciliation";
import { runProgressActiveDaysBackfill } from "../entrypoints/scheduledJobs/progressActiveDaysBackfill";
import { runStreakLeaderboardSnapshot } from "../entrypoints/scheduledJobs/streakLeaderboardSnapshot";
import { runWebGuestReaper } from "../entrypoints/scheduledJobs/webGuestReaper";
import { getBackendErrorLogDetails } from "../observability/cloudWatch";
import type { BackendService } from "../observability/sentry";

type StandaloneScheduledJob = Readonly<{
  name: BackendService;
  /** Runs fall on UTC times where (time - offsetMs) is a multiple of periodMs. */
  periodMs: number;
  offsetMs: number;
  /** The job's Lambda timeout, which bounds its batches the same way here. */
  budgetMs: number;
  run: (invocation: ScheduledJobInvocation) => Promise<unknown>;
}>;

export type StandaloneScheduler = Readonly<{
  stop: () => Promise<void>;
}>;

type LockRow = Readonly<{ acquired: boolean }>;

const claimQueryTimeoutMs = 5_000;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;

// The user-facing jobs of a self-host, on the EventBridge schedules and Lambda timeouts of
// infra/aws/lib/scheduled-jobs/.
const standaloneScheduledJobs: ReadonlyArray<StandaloneScheduledJob> = [
  {
    name: "generated-media-promotion", periodMs: minuteMs, offsetMs: 0, budgetMs: 2 * minuteMs,
    run: (invocation) => runGeneratedMediaPromotion({}, invocation),
  },
  {
    name: "multipart-completion-reconciliation", periodMs: minuteMs, offsetMs: 0, budgetMs: 2 * minuteMs,
    run: (invocation) => runMultipartCompletionReconciliation({}, invocation),
  },
  {
    name: "community-leaderboard-snapshot", periodMs: hourMs, offsetMs: 0, budgetMs: 5 * minuteMs,
    run: (invocation) => runCommunityLeaderboardSnapshot({}, invocation),
  },
  {
    name: "progress-active-days-backfill", periodMs: hourMs, offsetMs: 15 * minuteMs, budgetMs: 5 * minuteMs,
    run: (invocation) => runProgressActiveDaysBackfill({}, invocation),
  },
  {
    name: "daily-visitor-hash-salt-expiry", periodMs: dayMs, offsetMs: 0, budgetMs: minuteMs,
    run: (invocation) => runDailyVisitorHashSaltExpiry({}, invocation),
  },
  {
    name: "web-guest-reaper", periodMs: dayMs, offsetMs: 4 * hourMs + 30 * minuteMs, budgetMs: 5 * minuteMs,
    run: (invocation) => runWebGuestReaper({}, invocation),
  },
  {
    name: "country-retention", periodMs: dayMs, offsetMs: 4 * hourMs + 45 * minuteMs, budgetMs: 5 * minuteMs,
    run: (invocation) => runCountryRetention({}, invocation),
  },
  {
    name: "streak-leaderboard-snapshot", periodMs: dayMs, offsetMs: 12 * hourMs, budgetMs: 5 * minuteMs,
    run: (invocation) => runStreakLeaderboardSnapshot({}, invocation),
  },
];

function nextRunAtMs(job: StandaloneScheduledJob, afterMs: number): number {
  return Math.floor((afterMs - job.offsetMs) / job.periodMs) * job.periodMs + job.offsetMs + job.periodMs;
}

async function fenceDatabaseWrite(executor: DatabaseExecutor, jobName: string, slot: Date): Promise<void> {
  // PostgreSQL serializes a takeover with earlier writes even if their client lost the COMMIT response.
  const owner = await executor.query(
    `SELECT 1 FROM standalone.scheduled_job_runs
     WHERE job_name = $1 AND scheduled_at = $2 AND active_until > clock_timestamp()
     FOR SHARE`,
    [jobName, slot],
  );
  if (owner.rowCount !== 1) {
    throw new Error("Standalone scheduled job no longer owns its database write claim.");
  }
}

export async function runStandaloneScheduledJob(
  job: Pick<StandaloneScheduledJob, "name" | "budgetMs" | "run">,
  dueAtMs: number,
  stopSignal: AbortSignal,
): Promise<void> {
  const startedAtMs = Date.now();
  try {
    stopSignal.throwIfAborted();
    const claimDurationMs = job.budgetMs + claimQueryTimeoutMs;
    const client = new pg.Client({
      connectionString: await getDatabaseUrl(),
      application_name: "standalone-scheduler",
      connectionTimeoutMillis: claimQueryTimeoutMs,
      statement_timeout: claimQueryTimeoutMs,
      query_timeout: claimQueryTimeoutMs,
      options: `-c idle_session_timeout=${claimDurationMs}ms`,
      keepAlive: true,
      keepAliveInitialDelayMillis: claimQueryTimeoutMs,
    });
    const controller = new AbortController();
    const signal = AbortSignal.any([stopSignal, controller.signal]);
    client.on("error", (error: Error) => controller.abort(error));
    try {
      await client.connect();
      signal.throwIfAborted();
      const lock = await client.query<LockRow>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 3::bigint)) AS acquired",
        [`standalone-scheduled-job:${job.name}`],
      );
      if (lock.rows[0]?.acquired !== true) return;
      signal.throwIfAborted();

      const slot = new Date(dueAtMs);
      const deadlineAtMs = Date.now() + job.budgetMs;
      const monotonicDeadlineMs = performance.now() + job.budgetMs;
      const remainingTimeMs = (): number => Math.max(0, Math.floor(Math.min(
        deadlineAtMs - Date.now(),
        monotonicDeadlineMs - performance.now(),
      )));
      const deadlineError = new Error("Standalone scheduled job exceeded its invocation deadline.");
      const throwIfCanceled = (): void => {
        if (remainingTimeMs() === 0) controller.abort(deadlineError);
        signal.throwIfAborted();
      };
      // The database timestamps the lease after the worker's budget starts. Keep it through a
      // lost session or uncertain outcome. Clearing it leaves the slot recorded for deduplication.
      const claim = await client.query(
        `INSERT INTO standalone.scheduled_job_runs AS previous (job_name, scheduled_at, active_until)
         VALUES ($1, $2, clock_timestamp() + $3::integer * interval '1 millisecond')
         ON CONFLICT (job_name) DO UPDATE SET scheduled_at = EXCLUDED.scheduled_at,
           active_until = clock_timestamp() + $3::integer * interval '1 millisecond'
         WHERE previous.scheduled_at < EXCLUDED.scheduled_at
           AND (previous.active_until IS NULL OR previous.active_until <= clock_timestamp())`,
        [job.name, slot, claimDurationMs],
      );
      if (claim.rowCount !== 1) return;

      throwIfCanceled();
      let storageOutcomeUncertain = false;
      const deadlineTimer = setTimeout(() => controller.abort(deadlineError), remainingTimeMs());
      try {
        await standaloneScheduledJobScope.run({
          signal,
          throwIfCanceled,
          recordUncertainStorageMutation: () => { storageOutcomeUncertain = true; },
          fenceDatabaseWrite: (executor) => fenceDatabaseWrite(executor, job.name, slot),
        }, () => runDatabaseOperationsWithDeadline(deadlineAtMs, () => job.run({
          awsRequestId: randomUUID(),
          getRemainingTimeInMillis: remainingTimeMs,
          signal,
        })));
        throwIfCanceled();
      } finally {
        clearTimeout(deadlineTimer);
      }

      // A disconnected S3 request can still settle at the store. Media mutations also use
      // their existing per-object reconciliation, conditional writes, and writer/cleanup fences.
      if (storageOutcomeUncertain) return;
      await client.query(
        "UPDATE standalone.scheduled_job_runs SET active_until = NULL WHERE job_name = $1 AND scheduled_at = $2",
        [job.name, slot],
      );
    } finally {
      const closeTimer = setTimeout(() => client.connection.stream.destroy(), claimQueryTimeoutMs);
      try {
        await client.end();
      } finally {
        clearTimeout(closeTimer);
      }
    }
  } catch (error) {
    console.error({
      domain: "backend", action: "scheduled_job_failed", job: job.name, durationMs: Date.now() - startedAtMs,
      ...getBackendErrorLogDetails(error),
    });
  }
}

export function startStandaloneScheduler(): StandaloneScheduler {
  const timers = new Map<BackendService, NodeJS.Timeout>();
  const runningJobs = new Map<BackendService, Promise<void>>();
  const shutdown = new AbortController();

  const schedule = (job: StandaloneScheduledJob, afterMs: number): void => {
    const dueAtMs = nextRunAtMs(job, afterMs);
    timers.set(job.name, setTimeout(() => {
      if (shutdown.signal.aborted) return;
      // A run that outlasts the period skips the next turn, as the advisory lock would on another replica.
      if (!runningJobs.has(job.name)) {
        const running = runStandaloneScheduledJob(job, dueAtMs, shutdown.signal)
          .finally(() => runningJobs.delete(job.name));
        runningJobs.set(job.name, running);
      }
      // From the due time, so a timer that fires a little early cannot schedule the same turn again.
      schedule(job, Math.max(Date.now(), dueAtMs));
    }, Math.max(0, dueAtMs - Date.now())));
  };

  const nowMs = Date.now();
  for (const job of standaloneScheduledJobs) {
    schedule(job, nowMs);
  }

  return {
    stop: async () => {
      shutdown.abort(new Error("Standalone scheduler is stopping."));
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      await Promise.all(runningJobs.values());
    },
  };
}
