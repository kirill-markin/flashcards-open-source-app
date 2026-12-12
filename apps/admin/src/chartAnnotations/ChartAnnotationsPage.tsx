import { useId, useLayoutEffect, useRef, useState, type FormEvent, type JSX } from "react";
import {
  chartAnnotationTargetKeys,
  type AdminChartAnnotation,
  type AdminChartAnnotationInput,
  type ChartAnnotationTargetKey,
} from "../../../backend/src/admin/chartAnnotationContract";
import { createAdminChartAnnotation, deleteAdminChartAnnotation, updateAdminChartAnnotation } from "../adminApi";
import type { AdminAppConfig } from "../config";
import { AdminNavigation } from "../navigation/AdminNavigation";
import type { AdminChartAnnotations } from "./useChartAnnotations";

const targetLabels: Readonly<Record<ChartAnnotationTargetKey, string>> = {
  "web-engaged": "Web engaged",
  "app-store": "App Store",
  "google-play": "Google Play",
  "who-paid-us": "Who paid us",
  "new-and-returning": "New and returning people",
  "catalog-installs": "Catalog deck installs",
  "social-connections": "Social connections",
  "browser-checks": "Browser checks",
  "home-screen-widgets": "Home Screen widgets",
};

type AnnotationAction =
  | Readonly<{ kind: "create"; annotation: null }>
  | Readonly<{ kind: "edit" | "delete"; annotation: AdminChartAnnotation }>;

type ChartAnnotationsPageProps = Readonly<{
  config: AdminAppConfig;
  adminEmail: string;
  annotations: AdminChartAnnotations;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

function readAnnotationText(fields: FormData, name: "shortText" | "longText", storedText: string | undefined): string {
  const value = fields.get(name);
  if (typeof value !== "string") throw new Error(`The chart annotation form is missing the ${name} field.`);
  const text = value.replace(/\r\n?/gu, "\n");
  // Textareas normalize line endings, so preserve the stored value when the displayed text matches.
  return storedText?.replace(/\r\n?/gu, "\n") === text ? storedText : text;
}

function ChartAnnotationDialog(props: Readonly<{
  action: AnnotationAction;
  config: AdminAppConfig;
  onSaved: (annotation: AdminChartAnnotation) => void;
  onDeleted: (id: string) => void;
  onClose: () => void;
  onTerminalAdminError: ChartAnnotationsPageProps["onTerminalAdminError"];
}>): JSX.Element {
  const { action, config } = props;
  const { annotation } = action;
  const isDelete = action.kind === "delete";
  const title = isDelete ? "Delete chart annotation?" : action.kind === "edit" ? "Edit chart annotation" : "Add chart annotation";
  const titleId = useId();
  const confirmationId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (isSubmitting) return;
    const fields = new FormData(event.currentTarget);
    setErrorMessage(null);
    setIsSubmitting(true);
    try {
      if (action.kind === "delete") {
        await deleteAdminChartAnnotation(config, action.annotation.id);
        props.onDeleted(action.annotation.id);
        return;
      }

      const selectedTargets = fields.getAll("targets");
      const targetKeys = chartAnnotationTargetKeys.filter((key) => selectedTargets.includes(key));
      if (targetKeys.length === 0) throw new Error("Select at least one chart target.");
      const at = new Date(`${fields.get("at")}Z`);
      if (Number.isNaN(at.getTime()) || at.getUTCFullYear() < 1 || at.getUTCFullYear() > 9999) {
        throw new Error("Enter a valid UTC date and time with a year from 0001 to 9999.");
      }
      const input: AdminChartAnnotationInput = {
        at: at.toISOString(),
        shortText: readAnnotationText(fields, "shortText", annotation?.shortText),
        longText: readAnnotationText(fields, "longText", annotation?.longText),
        sourceUrl: String(fields.get("sourceUrl")) || null,
        targetKeys,
      };
      const saved = annotation === null
        ? await createAdminChartAnnotation(config, input)
        : await updateAdminChartAnnotation(config, annotation.id, input);
      props.onSaved(saved);
    } catch (error) {
      if (props.onTerminalAdminError(error, config)) return;
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="chart-annotation-dialog"
      aria-labelledby={titleId}
      aria-describedby={isDelete ? confirmationId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!isSubmitting) props.onClose();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      <form onSubmit={submit} aria-busy={isSubmitting}>
        {isDelete ? (
          <p id={confirmationId} className="chart-annotation-text">Delete “{action.annotation.shortText}” from its assigned charts?</p>
        ) : (
          <fieldset className="chart-annotation-fields" disabled={isSubmitting} aria-label="Annotation fields">
            <label>Date and time (UTC)
              <input name="at" type="datetime-local" step="0.001" required defaultValue={annotation?.at.slice(0, -1)} />
            </label>
            <label>Short label
              <textarea name="shortText" rows={2} required defaultValue={annotation?.shortText} />
            </label>
            <label>Details
              <textarea name="longText" rows={4} required defaultValue={annotation?.longText} />
            </label>
            <label>Source URL (optional)
              <input name="sourceUrl" type="url" defaultValue={annotation?.sourceUrl ?? ""} />
            </label>
            <fieldset className="chart-annotation-targets">
              <legend>Chart targets</legend>
              {chartAnnotationTargetKeys.map((key) => (
                <label key={key}>
                  <input name="targets" type="checkbox" value={key} defaultChecked={annotation?.targetKeys.includes(key)} />
                  {targetLabels[key]}
                </label>
              ))}
            </fieldset>
          </fieldset>
        )}
        {errorMessage === null ? null : <p className="filter-error" role="alert">{errorMessage}</p>}
        <div className="chart-annotation-actions">
          <button type="button" className="filter-button" disabled={isSubmitting} onClick={props.onClose}>Cancel</button>
          <button type="submit" className="filter-button" disabled={isSubmitting}>
            {isDelete ? (isSubmitting ? "Deleting…" : "Delete annotation") : (isSubmitting ? "Saving…" : "Save annotation")}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function ChartAnnotationsPage(props: ChartAnnotationsPageProps): JSX.Element {
  const { config, annotations } = props;
  const { state } = annotations;
  const [action, setAction] = useState<AnnotationAction | null>(null);
  const [notice, setNotice] = useState<string>("");

  function openDialog(nextAction: AnnotationAction): void {
    setNotice("");
    setAction(nextAction);
  }

  return (
    <main className="shell">
      <header className="hero">
        <h1>Chart annotations</h1>
        <div className="hero-meta"><span className="hero-badge">Signed in as {props.adminEmail}</span></div>
      </header>
      <AdminNavigation activePage="chart-annotations" levelOneMetricsSearch="" onNavigate={props.onNavigate} />
      <section className="dashboard-section" data-testid="chart-annotations-section" aria-label="Manage chart annotations">
        {state.status === "loading" ? <p className="report-state" role="status">Loading chart annotations…</p> : null}
        {state.status === "error" ? (
          <div className="report-state report-state-error" role="alert">
            <strong>Chart annotations failed to load.</strong><span>{state.message}</span>
            <button type="button" className="filter-button" onClick={annotations.retry}>Retry</button>
          </div>
        ) : null}
        {state.status === "ready" ? (
          <>
            <button type="button" className="filter-button" onClick={() => openDialog({ kind: "create", annotation: null })}>Add annotation</button>
            <p className="chart-annotation-notice" role="status">{notice}</p>
            {state.annotations.length === 0 ? <p className="state-copy">No chart annotations yet.</p> : (
              <ul className="chart-annotation-list">
                {state.annotations.map((annotation) => (
                  <li key={annotation.id}>
                    <strong className="chart-annotation-text">{annotation.shortText}</strong>
                    <p className="state-copy">
                      <time dateTime={annotation.at}>{annotation.at.slice(0, -1).replace("T", " ")} UTC</time>
                      {" · "}{annotation.targetKeys.map((key) => targetLabels[key]).join(", ")}
                    </p>
                    <div className="chart-annotation-actions">
                      <button type="button" className="filter-button filter-button-compact" aria-label={`Edit ${annotation.shortText}`}
                        onClick={() => openDialog({ kind: "edit", annotation })}>Edit</button>
                      <button type="button" className="filter-button filter-button-compact" aria-label={`Delete ${annotation.shortText}`}
                        onClick={() => openDialog({ kind: "delete", annotation })}>Delete</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </section>
      {action === null ? null : (
        <ChartAnnotationDialog
          action={action}
          config={config}
          onClose={() => setAction(null)}
          onTerminalAdminError={props.onTerminalAdminError}
          onSaved={(annotation) => {
            annotations.onSaved(annotation);
            setNotice("Annotation saved.");
            setAction(null);
          }}
          onDeleted={(id) => {
            annotations.onDeleted(id);
            setNotice("Annotation deleted.");
            setAction(null);
          }}
        />
      )}
    </main>
  );
}
