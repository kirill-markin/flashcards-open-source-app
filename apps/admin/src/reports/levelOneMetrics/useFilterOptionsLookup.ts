import { useEffect, useMemo, useState } from "react";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";

type FilterOptionsPending =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string; retry: () => void }>;

export type FilterOptionsStatus = FilterOptionsPending | Readonly<{ status: "ready" }>;
export type FilterOptionsLookup<Options> = FilterOptionsPending | Readonly<{ status: "ready"; options: Options }>;

/** One filter bar's option list over the selected range; `loadOptions` must be stable, as a module-level loader is. */
export function useFilterOptionsLookup<Options>(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  loadOptions: (config: AdminAppConfig, dateRange: AnalyticsDateRange, signal: AbortSignal) => Promise<Options>,
  unexpectedErrorMessage: string,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): FilterOptionsLookup<Options> {
  const [revision, setRevision] = useState<number>(0);
  // Hide a previous result during render, before the effect can cancel the old request.
  // The loader also captures inputs such as Group by and the comparison range.
  const request = useMemo(() => ({ config, dateRange, loadOptions }), [config, dateRange, loadOptions, revision]);
  const [result, setResult] = useState<Readonly<{
    request: typeof request;
    lookup: FilterOptionsLookup<Options>;
  }> | null>(null);
  useEffect(() => {
    const abortController = new AbortController();
    void request.loadOptions(request.config, request.dateRange, abortController.signal).then((options) => {
      if (!abortController.signal.aborted) setResult({ request, lookup: { status: "ready", options } });
    }).catch((error: unknown) => {
      if (abortController.signal.aborted || onTerminalAdminError(error, request.config)) return;
      const lookup: FilterOptionsLookup<Options> = {
        status: "error",
        message: error instanceof Error ? error.message : unexpectedErrorMessage,
        retry: () => setRevision((value) => value + 1),
      };
      setResult({ request, lookup });
    });
    return () => { abortController.abort(); };
  }, [request, unexpectedErrorMessage, onTerminalAdminError]);
  return result?.request === request ? result.lookup : { status: "loading" };
}
