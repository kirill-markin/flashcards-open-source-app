import { useEffect, useMemo, useState } from "react";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";

export type ReportRangeLoadState<Report> =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; report: Report }>;

export type ReportRangeLoad<Report> = Readonly<{
  state: ReportRangeLoadState<Report>;
  retry: () => void;
}>;

const loadingState = { status: "loading" } as const;

export function useReportRange<Report>(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange | null,
  title: string,
  loadReport: (dateRange: AnalyticsDateRange, signal: AbortSignal) => Promise<Report>,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): ReportRangeLoad<Report> {
  const [revision, setRevision] = useState(0);
  const request = useMemo(() => ({ config, dateRange, title, loadReport, onTerminalAdminError, revision }), [
    config, dateRange, title, loadReport, onTerminalAdminError, revision,
  ]);
  const [loaded, setLoaded] = useState<Readonly<{
    request: typeof request;
    state: ReportRangeLoadState<Report>;
  }> | null>(null);

  useEffect(() => {
    if (request.dateRange === null) return;
    const controller = new AbortController();
    void request.loadReport(request.dateRange, controller.signal).then((report) => {
      if (!controller.signal.aborted) setLoaded({ request, state: { status: "ready", report } });
    }).catch((error: unknown) => {
      if (controller.signal.aborted || request.onTerminalAdminError(error, request.config)) return;
      const message = error instanceof Error ? error.message : `Unexpected ${request.title} query error.`;
      setLoaded({ request, state: { status: "error", message } });
    });
    return () => { controller.abort(); };
  }, [request]);

  return {
    state: loaded?.request === request ? loaded.state : loadingState,
    retry: () => setRevision((value) => value + 1),
  };
}
