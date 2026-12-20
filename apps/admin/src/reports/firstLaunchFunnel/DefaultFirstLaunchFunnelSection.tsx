import { useEffect, useLayoutEffect, useMemo, useState, type JSX } from "react";
import { buildAdminFirstLaunchSnapshotRange } from "../../../../backend/src/levelOneReports/firstLaunchSnapshot";
import { AdminApiError, fetchAdminFirstLaunchSnapshot, reviewEventPlatforms } from "../../adminApi";
import { formatGeneratedAt } from "../../charts/formatting";
import { buildDefaultAnalyticsFilterState } from "../../filters/analyticsFilters";
import { areStringListsEqual } from "../../filters/analyticsFiltersUrl";
import type { FunnelRangeReport, FunnelRangeReportsState } from "../funnels/funnelRangeReports";
import { FirstLaunchFunnelSection, FirstLaunchFunnelView, type FirstLaunchFunnelSectionProps } from "./FirstLaunchFunnelSection";
import { firstLaunchFunnelTitle } from "./firstLaunchFunnelTitle";
import { loadFirstLaunchFunnelReport, type FirstLaunchFunnelReport } from "./query";

type FirstLaunchLoad =
  | Readonly<{ revision: number; status: "ready"; report: FirstLaunchFunnelReport }>
  | Readonly<{
    revision: number;
    status: "error";
    message: string;
    report: FirstLaunchFunnelReport | null;
  }>;

const staleAfterMs = 15 * 60 * 1000;
const loadingState = { status: "loading" } as const;

function FirstLaunchLastUpdated({ generatedAtUtc }: Readonly<{ generatedAtUtc: string }>): JSX.Element {
  const staleAt = Date.parse(generatedAtUtc) + staleAfterMs;
  const [isStale, setIsStale] = useState(() => Date.now() >= staleAt);

  useEffect(() => {
    if (isStale) return;
    const timer = window.setTimeout(() => setIsStale(true), Math.max(0, staleAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [isStale, staleAt]);

  return (
    <>
      Last updated <time dateTime={generatedAtUtc}>{formatGeneratedAt(generatedAtUtc)}</time>
      {isStale ? " · Stale (over 15 minutes old)" : null}
    </>
  );
}

function getErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : `Unexpected ${firstLaunchFunnelTitle} request error.`;
  return error instanceof AdminApiError && error.requestId !== null ? `${message} Request ID ${error.requestId}.` : message;
}

export function JourneysFirstLaunchFunnelSection(props: FirstLaunchFunnelSectionProps): JSX.Element {
  const { dateRange, comparisonDateRange, eventPlatforms, connectionCountries, appUiLanguages } = props.filters;
  const defaultRange = buildAdminFirstLaunchSnapshotRange(new Date().toISOString());
  if (comparisonDateRange === null
    && dateRange.from === defaultRange.from && dateRange.to === defaultRange.to
    && areStringListsEqual(eventPlatforms, reviewEventPlatforms)
    && connectionCountries.length === 0 && appUiLanguages.length === 0) {
    return <DefaultFirstLaunchFunnelSection key={`${dateRange.from}/${dateRange.to}`} {...props} />;
  }

  return <FirstLaunchFunnelSection {...props} />;
}

export function DefaultFirstLaunchFunnelSection(props: FirstLaunchFunnelSectionProps): JSX.Element {
  const { config, onTerminalAdminError } = props;
  const { dateRange } = props.filters;
  const { from, to } = dateRange;
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<FirstLaunchLoad | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const waitingForRange = props.isRangeLoading && loaded === null && revision === 0;

  useLayoutEffect(() => {
    if (waitingForRange) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const snapshotRange = buildAdminFirstLaunchSnapshotRange(`${to}T00:00:00.000Z`);

    async function load(): Promise<void> {
      if (revision === 0 && from === snapshotRange.from) {
        try {
          const snapshot = await fetchAdminFirstLaunchSnapshot(config, signal);
          if (signal.aborted) return;
          if (snapshot !== null && snapshot.from === from && snapshot.to === to) {
            setLoaded({ revision, status: "ready", report: snapshot.report });
            return;
          }
        } catch (error) {
          if (signal.aborted || onTerminalAdminError(error, config)) return;
          setSnapshotError(getErrorMessage(error));
        }
      }

      try {
        const report = await loadFirstLaunchFunnelReport(config, buildDefaultAnalyticsFilterState({ from, to }), null, signal);
        if (signal.aborted) return;
        if (typeof report.generatedAtUtc !== "string" || !Number.isFinite(Date.parse(report.generatedAtUtc))) {
          throw new Error(`The ${firstLaunchFunnelTitle} query returned an invalid execution timestamp.`);
        }
        setLoaded({ revision, status: "ready", report });
      } catch (error) {
        if (signal.aborted || onTerminalAdminError(error, config)) return;
        const message = getErrorMessage(error);
        setLoaded((previous) => ({
          revision,
          status: "error",
          message,
          report: previous?.report ?? null,
        }));
      }
    }

    void load();
    return () => controller.abort();
  }, [config, from, onTerminalAdminError, revision, to, waitingForRange]);

  const isLoading = loaded?.revision !== revision;
  const error = !isLoading && loaded.status === "error" ? loaded : null;
  const report = loaded?.report ?? null;
  const primary = useMemo<FunnelRangeReport<FirstLaunchFunnelReport> | null>(() => report === null ? null : {
    key: "a",
    seriesLabel: null,
    dateRange,
    report,
  }, [dateRange, report]);
  const readyState = useMemo<FunnelRangeReportsState<FirstLaunchFunnelReport> | null>(
    () => primary === null ? null : { status: "ready", ranges: [primary] },
    [primary],
  );
  const refresh = (): void => {
    if (!isLoading) setRevision(revision + 1);
  };

  return (
    <FirstLaunchFunnelView
      {...props}
      loadState={readyState ?? error ?? loadingState}
      primary={primary}
      retry={refresh}
      reportControls={
        <>
          {report === null ? null : (
            <div className="activity-coverage-note first-launch-update-controls">
              <span role="status" data-testid="first-launch-last-updated">
                <FirstLaunchLastUpdated key={report.generatedAtUtc} generatedAtUtc={report.generatedAtUtc} />
              </span>
              <button
                className="filter-button filter-button-compact"
                type="button"
                data-testid="first-launch-refresh"
                aria-disabled={isLoading}
                onClick={refresh}
              >
                {isLoading ? "Refreshing…" : "Refresh now"}
              </button>
            </div>
          )}
          {snapshotError === null ? null : (
            <div className="report-state report-state-warning" role="alert" data-testid="first-launch-snapshot-error">
              <strong>{firstLaunchFunnelTitle} snapshot unavailable.</strong>
              <span>{snapshotError} Reload the page to check the snapshot again.</span>
            </div>
          )}
          {primary === null || error === null ? null : (
            <div className="report-state report-state-error" role="alert" data-testid="first-launch-refresh-error">
              <strong>{firstLaunchFunnelTitle} refresh failed. Showing the last result.</strong>
              <span>{error.message} Select Refresh now to retry.</span>
            </div>
          )}
        </>
      }
    />
  );
}
