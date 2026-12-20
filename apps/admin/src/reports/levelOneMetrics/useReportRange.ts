import { useCallback, useEffect, useMemo, useState } from "react";
import type { AdminAppConfig } from "../../config";

export type ReportRangeLoadState<Report> =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; report: Report }>;

export type ReportRangeLoad<Report> = Readonly<{
  state: ReportRangeLoadState<Report>;
  retry: () => void;
}>;

const loadingState = { status: "loading" } as const;

// Shared filter edits rebuild the selection. Keep equal inputs running, but drop changed
// inputs immediately so cleanup aborts the old query at the start of the debounce.
export function useSettledReportSelection<Selection extends object>(
  selection: Selection | null,
  isSettling: boolean,
): Selection | null {
  const key = JSON.stringify(selection);
  const [settled, setSettled] = useState(() => isSettling ? null : { key, selection });
  if (settled?.key === key) return settled.selection;
  if (!isSettling) {
    setSettled({ key, selection });
  } else if (settled !== null) {
    setSettled(null);
  }
  return null;
}

export function useReportRange<Selection, Report>(
  config: AdminAppConfig,
  selection: Selection | null,
  title: string,
  loadReport: (selection: Selection, signal: AbortSignal) => Promise<Report>,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): ReportRangeLoad<Report> {
  const getErrorMessage = useCallback((error: unknown): string =>
    error instanceof Error ? error.message : `Unexpected ${title} query error.`, [title]);
  return useReportQuery(config, selection, loadReport, getErrorMessage, onTerminalAdminError);
}

export function useReportQuery<Selection, Report>(
  config: AdminAppConfig,
  selection: Selection | null,
  loadReport: (selection: Selection, signal: AbortSignal) => Promise<Report>,
  getErrorMessage: (error: unknown) => string,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): ReportRangeLoad<Report> {
  const [revision, setRevision] = useState(0);
  const request = useMemo(() => ({ config, selection, loadReport, getErrorMessage, onTerminalAdminError, revision }), [
    config, selection, loadReport, getErrorMessage, onTerminalAdminError, revision,
  ]);
  const [loaded, setLoaded] = useState<Readonly<{
    request: typeof request;
    state: ReportRangeLoadState<Report>;
  }> | null>(null);

  useEffect(() => {
    if (request.selection === null) return;
    const controller = new AbortController();
    void request.loadReport(request.selection, controller.signal).then((report) => {
      if (!controller.signal.aborted) setLoaded({ request, state: { status: "ready", report } });
    }).catch((error: unknown) => {
      if (controller.signal.aborted || request.onTerminalAdminError(error, request.config)) return;
      const message = request.getErrorMessage(error);
      setLoaded({ request, state: { status: "error", message } });
    });
    return () => { controller.abort(); };
  }, [request]);

  return {
    state: loaded?.request === request ? loaded.state : loadingState,
    retry: () => setRevision((value) => value + 1),
  };
}
