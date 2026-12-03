import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseExecutor } from "../database/core";

type StandaloneScheduledJobScope = Readonly<{
  signal: AbortSignal;
  throwIfCanceled: () => void;
  recordUncertainStorageMutation: () => void;
  fenceDatabaseWrite: (executor: DatabaseExecutor) => Promise<void>;
}>;

export const standaloneScheduledJobScope = new AsyncLocalStorage<StandaloneScheduledJobScope>();
