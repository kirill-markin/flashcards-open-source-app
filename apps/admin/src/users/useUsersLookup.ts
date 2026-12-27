import { useEffect, useState } from "react";
import { AdminApiError } from "../adminApi";
import type { AdminAppConfig } from "../config";

export type UsersQueryContext = Readonly<{
  config: AdminAppConfig;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

type LookupResult<T> = Readonly<{ status: "ready"; value: T }> | Readonly<{ status: "error"; message: string }>;
type Lookup<T> = (signal: AbortSignal) => Promise<T>;

export function getUsersErrorMessage(error: unknown): string {
  if (error instanceof AdminApiError && error.requestId !== null && !error.message.includes(error.requestId)) {
    return `${error.message} Request ID ${error.requestId}.`;
  }
  return error instanceof Error ? error.message : "Unexpected Users query error.";
}

export function useUsersLookup<T>(
  { config, onTerminalAdminError }: UsersQueryContext,
  load: Lookup<T> | null,
): (LookupResult<T> | Readonly<{ status: "loading" }>) & Readonly<{ retry: () => void }> {
  const [revision, setRevision] = useState(0);
  const [completed, setCompleted] = useState<Readonly<{
    load: Lookup<T>;
    revision: number;
    result: LookupResult<T>;
  }> | null>(null);

  useEffect(() => {
    if (load === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      void load(signal).then((value) => {
        if (!signal.aborted) setCompleted({ load, revision, result: { status: "ready", value } });
      }).catch((error: unknown) => {
        if (signal.aborted || onTerminalAdminError(error, config)) return;
        setCompleted({ load, revision, result: { status: "error", message: getUsersErrorMessage(error) } });
      });
    }, 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [config, load, onTerminalAdminError, revision]);

  const result = completed?.load === load && completed.revision === revision
    ? completed.result
    : { status: "loading" as const };
  return { ...result, retry: () => setRevision((value) => value + 1) };
}
