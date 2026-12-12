import type { JSX } from "react";
import { formatChartNoteNumber, lastCircledChartNoteNumber, type PlacedChartNote } from "./chartNotes";

/** `null` reserves a row while the chart loads so its key does not push the page down. */
export function ChartNotesKey(props: Readonly<{
  notes: ReadonlyArray<PlacedChartNote> | null;
  expandable?: boolean;
}>): JSX.Element | null {
  if (props.notes === null) return <p className="chart-notes-key chart-notes-key-placeholder" aria-hidden="true">{"\u00a0"}</p>;
  if (props.notes.length === 0) return null;
  const expandAll = props.expandable || props.notes.length > lastCircledChartNoteNumber;
  const hasExpandableNotes = expandAll || props.notes.some((note) => note.id !== undefined);
  const entries = props.notes.map((note, index) => {
    const number = formatChartNoteNumber(note.number);
    if (expandAll || note.id !== undefined) {
      const key = note.id === undefined ? note.number : `${note.id}:${note.comparisonSide ?? "a"}`;
      return (
        <details key={key}>
          <summary>{number} {note.shortText}</summary>
          <p>
            {note.longText}
            {note.sourceUrl == null ? null : <> <a href={note.sourceUrl} target="_blank" rel="noreferrer">Source</a></>}
          </p>
        </details>
      );
    }
    return (
      <span key={note.number}>
        {hasExpandableNotes || index === 0 ? "" : " · "}{number}{" "}
        {note.sourceUrl == null ? note.shortText : (
          <a href={note.sourceUrl} target="_blank" rel="noreferrer">{note.shortText}</a>
        )}
      </span>
    );
  });
  return hasExpandableNotes
    ? <div className="chart-notes-key chart-notes-key-expandable">{entries}</div>
    : <p className="chart-notes-key">{entries}</p>;
}
