/**
 * What a scheduled job reads from its invocation. A Lambda `Context` satisfies it, and so does the
 * standalone scheduler (apps/backend/src/deployment/standaloneScheduler.ts), which runs the same jobs
 * in the API process.
 */
export type ScheduledJobInvocation = Readonly<{
  awsRequestId: string;
  signal?: AbortSignal;
  getRemainingTimeInMillis: () => number;
}>;
