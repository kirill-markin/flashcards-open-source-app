import * as d3 from "d3";
import { Fragment, useCallback, useState, type JSX } from "react";
import { breakdownOtherValue } from "../../charts/stackedBreakdownChart";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { AdminLink } from "../../navigation/AdminLink";
import { getUserPath } from "../../routing";
import { getDataTablePageCount } from "../../table/dataTableModel";
import { BreakdownChartSection } from "../levelOneMetrics/BreakdownSection";
import { showPlatform } from "../levelOneMetrics/PeopleBreakdownSections";
import { useReportRange, type ReportRangeLoad } from "../levelOneMetrics/useReportRange";
import {
  eventDimensions, loadStudyEvents, type EventDimension, type SourceHistory, type StudyEvents,
} from "./studyEventsQuery";
import type { StudyEventColumn, StudyEventSelection } from "./studyEventsSql";

type Props = StudyEventSelection & Readonly<{
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

const showValue = (value: string): string => value;
const getPersonPath = (value: string): string | null => value === breakdownOtherValue ? null : getUserPath(value, "activity");
const formatCount = d3.format(",d");
const labels = { later: "Later", "show-answer": "Show answer", ratings: "Saved ratings" };
const eventExplanations = {
  later: "Each Later choice counts once in its recorded mode, even without a saved rating.",
  "show-answer": "Each recorded answer reveal counts once, even without a saved rating. Clients can miss reveals, so ratings can exceed reveals.",
  ratings: "Again, Hard, Good and Easy each count as one saved rating, even if the client missed the reveal.",
};

function coverageNote(history: ReadonlyArray<SourceHistory>, range: AnalyticsDateRange): string {
  return history.flatMap(({ label, from }) => {
    if (from === null || from > range.to) return [`${label} unavailable.`];
    return from > range.from ? [`${label} from ${from}.`] : [];
  }).join(" ");
}

function EventTable(props: Props & Readonly<{
  report: StudyEvents;
  refreshReport: () => void;
  dimension: EventDimension;
  title: string;
}>): JSX.Element {
  const { config, report, dimension, title, dateRange, onTerminalAdminError } = props;
  const [page, setPage] = useState(0);
  const loadPage = useCallback((_range: AnalyticsDateRange, signal: AbortSignal) =>
    report.loadPage(page, signal), [report, page]);
  const { state, retry } = useReportRange(config, page === 0 ? null : dateRange, title, loadPage, onTerminalAdminError);
  if (page > 0 && state.status === "ready" && state.report === null) {
    return (
      <div className="report-state report-state-error" role="alert">
        <span>{title} totals changed. Refresh this report to restart from page 1.</span>
        <button type="button" className="filter-button" onClick={props.refreshReport}>Refresh report</button>
      </div>
    );
  }
  const personPage = page === 0 ? report.firstPage : state.status === "ready" ? state.report : null;
  const rows = dimension === "person" ? personPage?.people : report.charts[dimension].totals;
  const pages = dimension === "person" ? getDataTablePageCount(report.firstPage.count) : 1;
  return (
    <>
      {pages > 1 ? (
        <div className="study-event-pages" role="group" aria-label={`${title} pages`}>
          <button type="button" className="filter-button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <span>Page {page + 1} of {pages}</span>
          <button type="button" className="filter-button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      ) : null}
      {rows === undefined ? (
        state.status === "error" ? (
          <div className="report-state report-state-error">
            <span>{state.message}</span>
            <button type="button" className="filter-button" onClick={retry}>Retry</button>
          </div>
        ) : <p role="status">Loading people…</p>
      ) : (
        <div className="funnel-group-table-shell study-event-table" role="region" aria-label={`${title} period totals`} tabIndex={0}>
          <table className="funnel-group-table">
            <thead>
              <tr>
                <th scope="col">{dimension === "person" ? `People (${formatCount(report.firstPage.count)})` : dimension === "platform" ? "Platform" : "Device"}</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <tr key={entry.value}>
                  <th scope="row">
                    {dimension === "person" ? (
                      <AdminLink path={getUserPath(entry.value, "activity")} className="study-event-link" onNavigate={props.onNavigate}>
                        {entry.label}
                      </AdminLink>
                    ) : dimension === "platform" ? showPlatform(entry.value) : entry.label}
                  </th>
                  <td>{formatCount(entry.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function EventChart(props: Props & Readonly<{
  column: StudyEventColumn;
  dimension: EventDimension;
  load: ReportRangeLoad<StudyEvents>;
}>): JSX.Element {
  const { column, dimension, load, dateRange } = props;
  const title = `${labels[column]} by ${dimension}`;
  const id = `who-studied-${column}-by-${dimension}`;
  const report = load.state.status === "ready" ? load.state.report : null;
  const note = report === null ? "" : coverageNote(report.history, dateRange);
  const other = report?.charts[dimension].totals.find((item) => item.value === breakdownOtherValue);
  return (
    <BreakdownChartSection
      title={title}
      period={props.period}
      testId={`${id}-section`}
      explanationId={`${id}-explanation`}
      explanation={<>
        <li>{eventExplanations[column]}</li>
        {dimension === "person" ? <li>The five people with the most events of this kind in the period have their own colours. The table links everyone, including people in Other, to Activity.</li> : null}
        {dimension === "platform" ? <li>Each event counts under its own platform. Events with no resolved platform count under Unresolved.</li> : null}
        {dimension === "device" ? <li>Agent API has its own category. Missing or unsupported device details count under Unknown or Web · Unknown device.</li> : null}
        <li>Mode, Platform and Device filter individual events. App version uses each person’s last app open on a selected platform and device during the covered days of each UTC bar.</li>
        <li>Only credentialed events count. The shared exclusions apply and merged guests count under their account.</li>
        <li>Coverage starts at the first recorded event of this kind in each mode. Totals include only recorded days. Today is in progress and offline syncs can revise past bars.</li>
      </>}
      countLabel={labels[column]}
      chartLayout="compact"
      unavailableBarText="Unavailable before the first recorded event."
      noAvailableBarText="No retained history for these events in this range."
      load={{
        state: load.state.status === "ready" ? { status: "ready", report: load.state.report.charts[dimension].chart } : load.state,
        retry: load.retry,
      }}
      formatValue={dimension === "platform" ? showPlatform : showValue}
      buildExtraNotes={null}
      keyLink={dimension === "person" ? { getPath: getPersonPath, onNavigate: props.onNavigate } : null}
      summary={report === null ? null : (
        <div className="study-event-summary">
          <strong>Period total {report.total === null ? "Unavailable" : formatCount(report.total)}</strong>
          {other === undefined ? null : <span>Other {formatCount(other.total)}</span>}
          {note === "" ? null : <span>{note}</span>}
        </div>
      )}
      bucketNote={(bucket) => report === null ? "" : coverageNote(report.history, bucket)}
      showDataTable
    >
      {report !== null && report.firstPage.count > 0 ? <EventTable {...props} title={title} report={report} refreshReport={load.retry} /> : null}
    </BreakdownChartSection>
  );
}

function useStudyEvents(props: Props, column: StudyEventColumn): ReportRangeLoad<StudyEvents> {
  const { config, mode, period, eventPlatforms, eventDeviceTypes, appVersions } = props;
  const load = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadStudyEvents(config, column, range, { mode, period, eventPlatforms, eventDeviceTypes, appVersions }, signal),
  [config, column, mode, period, eventPlatforms, eventDeviceTypes, appVersions]);
  return useReportRange(config, props.dateRange, labels[column], load, props.onTerminalAdminError);
}

export function WhoStudiedReviewEventSections(props: Props): JSX.Element {
  const later = useStudyEvents(props, "later");
  const showAnswer = useStudyEvents(props, "show-answer");
  const ratings = useStudyEvents(props, "ratings");
  return (
    <div className="level-1-metrics-grid study-event-grid">
      {eventDimensions.map((dimension) => (
        <Fragment key={dimension}>
          <EventChart {...props} column="later" dimension={dimension} load={later} />
          <EventChart {...props} column="show-answer" dimension={dimension} load={showAnswer} />
          <EventChart {...props} column="ratings" dimension={dimension} load={ratings} />
        </Fragment>
      ))}
    </div>
  );
}
